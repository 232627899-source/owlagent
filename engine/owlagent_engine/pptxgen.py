"""自动 PPT 生成（篇22 · P1 核心管线）：Markdown 成品 → 排版精良、视觉统一的 .pptx。

本模块按篇22 实现 P1：大纲 → 设计令牌 → **确定性排版**（字号层级 §3.1、网格边距 §3.2、密度上限）
→ 装配真 .pptx（真文本框 + 母版、微软雅黑 Light + 回退链、16:9）。背景用纯色/几何（P1），
生图背景/插图/图标(P2)、LOGO 品牌(P3)、局部修改(P4)后续接入。

依赖：装配用成熟 pptx 库（篇22 §8 明确建议）。缺库时由调用方优雅降级（不崩）。
排版坐标一律由本模块按规则确定性计算——绝不交给大模型，保证"同输入同版面、绝不错乱"（§2.5）。
"""

from __future__ import annotations

import re
# ── 要点解析族：2026-08-22 等价拆出到 pptparse.py（热点下降第二块·逐字节未动），此处原样再导出——
# 本文件渲染函数与既有测试（直引 pptxgen._bullet_split / _stat_split / _gantt_split 等）全部零改动。
from .pptparse import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    _BA_AFTER_RE,
    _BA_BEFORE_RE,
    _BA_PREFIX,
    _PERSON_HEAD_RE,
    _PERSON_ROLE_RE,
    _PERSON_SEP_CHARS,
    _CN_SURNAMES,
    _ICON_TAG_RE,
    _CLEAN_NUM_VAL_RE,
    _STAT_COLON_RE,
    _STAT_PIPE_RE,
    _STAT_VAL_RE,
    _YEAR_VAL_RE,
    _BAR_RE,
    _FW_DIGITS,
    _PCT_RE,
    _SCORE_RE,
    _SHARE_RE,
    _CURVE_RE,
    _GANTT_RANGE_RE,
    _WF_NUM_RE,
    _BULLET_NUM_RE,
    _DUMBBELL_NUM_RE,
    _DUMBBELL_SEP_RE,
    _disp_len,
    _label_split,
    _beforeafter_split,
    _person_split,
    _looks_person_entry,
    _extract_icon,
    _stat_split,
    _bar_split,
    _pct_split,
    _score_split,
    _share_split,
    _curve_split,
    _gantt_unit_days,
    _gantt_normalize_units,
    _gantt_split,
    _waterfall_split,
    _bullet_split,
    _dumbbell_split,
    _num_unit_runs,
    _fold_subbullets,
)
# ── 配色族：2026-08-22 等价拆出到 pptstyle.py（逐字节未动·纯函数零状态），此处原样再导出——
# 渲染侧与既有测试（pptxgen.NAVY / pptxgen._brand_palette 等）全部零改动。
from .pptxskin import solid_bg, grad_bg, _fill_alpha, _band_alpha  # noqa: F401 底纹/透明族（2026-10-18 拆分第 2 步·原样再导出）
from .pptstyle import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    NAVY,
    NAVY_HI,
    _BRAND_KW_RE,
    _hex,
    _shade_hex,
    _chart_series_colors,
    _ink_for,
    _theme_from_rgb,
    _brand_color_from_style,
    _hex_rgb,
    _brand_palette,    SZ_BODY,
    SLIDE_W,
    SLIDE_H,
    MARGIN_X,
    MARGIN_Y,
    _EMU_PER_PT,
    _TK_BOX_H,
    _TK_BOX_GAP,
    _TK_FOOT_UP,
    _takeaway_box,
    _chars_per_line,
    _lines_at,
    _est_lines,
    CARD_BADGE_ZONE,
    CARD_LINE_H,
    CARD_PAD,
    CARD_MIN_H,
    _card_h,
    _center_band,
    _fit_label,
    _circle_text_fit,
    _calm_side,
    _img_darkness,

)



# 文本入 run 前要剔除的三类非法字符（与 docx/xlsx 的 _XML_ILLEGAL、pdf 的 _PDF_CTRL 取同一字符范围、四引擎一致）：
# ①C0 控制符（\x00-\x08 \x0b \x0c \x0e-\x1f；制表\x09/换行\x0a/回车\x0d 保留）——抓取来的网页文本常夹带，
#   python-pptx 既不报错也不丢弃，而是按 OOXML 的 _xHHHH_ 转义码原样写进幻灯片 → 页面冒出"_x0007_"之类可见乱码（已实测复现）。
# ②孤立代理项 \ud800-\udfff——Python3 里合法 emoji 是单个码点(≥U+10000)、决不落在代理区，凡落该区必是上游解码残留的
#   "半个代理"；留着会让 lxml 序列化 .encode("utf-8") 抛 UnicodeEncodeError、整份 PPT 生成当场崩溃（已实测复现）。
# ③BMP 末两个非字符 U+FFFE / U+FFFF——XML 1.0 文法禁止；混进文本会让 python-pptx 序列化当场抛 ValueError、整份 PPT 出不来
#   （已实测复现）。docx/xlsx 自有补丁起已剔，这里同口径补齐，免单这一条不一致。
_PPT_CTRL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


# ── 主题与命名族：2026-08-24 等价拆出到 pptxtheme.py（逐字节未动·纯函数+常量），此处原样再导出——
# 渲染侧与既有测试（pptxgen.GOLD / pptxgen._wants_light / pptxgen._verbatim_name 等）全部零改动。
from .pptxtheme import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    GOLD, COPPER, TEXT_LIGHT, CREAM, MUTED, _DARK, SZ_COVER, SZ_SUBTITLE, SZ_SECTION, SZ_TITLE, SZ_TAKE, SZ_AUX, MAX_BULLETS, BODY_TOP, CARD_COL_W, CARD_GAP, BODY_CARD_H,
    _LIGHT, _THEMES, _DOC_KINDS,
    _wants_light, _pick_theme, _hub_center_label, _org_root_label, _doc_kind_label, _cover_chips,
    _bullet_provenance_name, _verbatim_name, _SECTION_NUM_RE, _strip_section_num,
)
FONT = "Noto Sans SC Light"  # 全套唯一字体（§2.6 / §3.1）；2026-07-30 起出厂默认＝思源黑体 Light（用户明令：用户没指定字体时文档默认用它；开源 SIL OFL 可商用，随包内置字体文件、不依赖用户系统装没装）

# 模块 E·品牌字体令牌（开发文档 §7.3「套…字体」）：markdown_to_pptx 每次按 brand_font_zh/en 设置；缺则保持默认 FONT。
# 默认＝FONT 故品牌未启用时全套字体逐字节零回归（引擎每条消息一个进程，模块级状态安全·无并发）。
_ACTIVE_FONT = FONT          # 东亚(中文)字体：品牌启用换品牌中文字体，否则 FONT
_ACTIVE_FONT_LATIN = None    # 西文字体：None＝跟随 _ACTIVE_FONT；品牌配了西文字体才单设 latin

# 浅色专业主题（品牌手册 / 企业介绍等用；干净白底 + 深字 + 专业蓝，参照用户那份品牌 PPT 的气质，§用户 2026-06-11）


def _page_theme_text(pg):
    """把一页的「标题 + 该页要点里的关键词」拼成一句更完整的**画面主题文本**，逐页喂给生图模型，让每页背景图
    随**该页真实文字/排版内容**定制、绝不再千篇一律（用户 2026-07-02 issue1：背景图要根据该页 PPT 的文字内容匹配）。
    只取每条要点的"前半句/标签"里的短关键词（去标点、限长、去重、至多 4 个），既抓住该页语义、又不会把整段正文
    甩进提示词冲淡主体。无可用关键词则回退用标题本身（与旧行为一致·零回归）。"""
    title = (pg.get("title") or "").strip()
    keys = []
    for b in (pg.get("bullets") or []):
        if not isinstance(b, dict):
            continue
        t = (b.get("text") or "").strip()
        if not t:
            continue
        head, _body = _label_split(t)
        frag = re.split(r"[，。,.；;、\n]", (head or t))[0].strip()[:12]
        if frag and frag not in keys:
            keys.append(frag)
        if len(keys) >= 4:
            break
    if not keys:
        return title
    return (f"{title}：{'、'.join(keys)}"[:80] if title else "、".join(keys)[:80])


# 前后对比分组（#337）：把若干「改造前：… / 改造后：…」点按「前 / 后」标签分成两组，让"前后对比"版式不再
#  只支持"恰好两段(1 前 + 1 后)"，也能容纳"2 前 + 2 后"等多对多——左面板列全部"前"、右面板列全部"后"，每条
#  一行。只认显式的「X 前 / X 后」标签家族（与标题门控同一套转变词）＋光秃"前/后"＋少量时间同义词，并用
#  fullmatch 锁死整个标签，绝不误伤"目前 / 落后 / 前所未有"等普通词。任一组为空（分不出明确的前后两边）则回
#  None，交回 n==2 老两段路或上层回落宫格——绝不把分不干净的内容硬塞进前后双面板。门控与渲染共用这一处真源。




# 常见百家姓（用于"团队 / 人物卡"版式判定）：人名册条目头多是"姓 + 名"，姓打头＝真人物；"决策 / 规模 / 职责"等
#  普通名词打头则不是人——据此把"核心团队（人物名册）"与"管理团队职责 / 团队建设原则（论述页）"区分开，
#  避免把论述页误做成头像卡。覆盖约 110 个高频姓氏（约占人口 96%），漏判仅退化为宫格、不会乱配头像。


# 人物名册条目"姓名〔分隔〕头衔[ + 简介]"的自然写法：姓名后接 中点(·•・･)／竖线(｜丨|)／斜杠(/／)／空格／顿号／
#  逗号／冒号 等分隔都认。用户常写"张明 · 创始人兼 CEO：简介""李华｜首席技术官""王芳，首席运营官""赵雷 资深架构师"
#  ——原先只认"姓名：头衔"这一种窄式（_label_split 仅切冒号），其余自然写法全被漏判、整页人名册退化成光秃宫格。
#  这里把分隔符放宽、并让"门控"与"渲染"共用同一拆分，口径归一。
























def _set_font(run, name: str | None = None) -> None:
    """显式声明西文/东亚/复杂文种字体（§2.6：中文 eastAsia 与西文均显式，缺字体回退不乱版）。
    name=None（绝大多数调用）→ 取模块级当前字体 _ACTIVE_FONT（品牌启用时＝品牌中文字体），
    并在配了品牌西文字体时让 latin 单走西文字体（中文 ea / 西文 latin 各得其所）；
    显式传 name（如代码块等少数场景）则一切照旧（latin/ea/cs 同设该 name），逐字节零回归。"""
    from pptx.oxml.ns import qn

    nm = name or _ACTIVE_FONT
    latin = (_ACTIVE_FONT_LATIN if (name is None and _ACTIVE_FONT_LATIN) else nm)
    run.font.name = nm
    rPr = run._r.get_or_add_rPr()
    for tag, face in (("a:latin", latin), ("a:ea", nm), ("a:cs", nm)):
        el = rPr.find(qn(tag))
        if el is None:
            el = rPr.makeelement(qn(tag), {})
            rPr.append(el)
        el.set("typeface", face)


def _set_font_obj(font, name: str | None = None) -> None:
    """Font **对象**版三通道设字体（表格/图表宋体 bug 根治·用户 2026-07-03）：chart.font / legend.font /
    tick_labels.font / data_labels.font 这类 python-pptx Font 对象只有 .name——**只写 a:latin（西文通道）**，
    中文字形走 a:ea（东亚通道），不补就回落主题默认（python-pptx 空白模板＝宋体）。
    与 _set_font（run 版）同一口径：latin 走西文字体（配了品牌西文时）、ea/cs 走中文字体。"""
    from pptx.oxml.ns import qn

    nm = name or _ACTIVE_FONT
    latin = (_ACTIVE_FONT_LATIN if (name is None and _ACTIVE_FONT_LATIN) else nm)
    font.name = latin  # python-pptx 只写 a:latin
    rPr = getattr(font, "_rPr", None)  # Font 包的就是 rPr/defRPr 元素（python-pptx 公开实现）
    if rPr is None:
        return
    for tag, face in (("a:ea", nm), ("a:cs", nm)):
        el = rPr.find(qn(tag))
        if el is None:
            el = rPr.makeelement(qn(tag), {})
            rPr.append(el)
        el.set("typeface", face)


def _set_theme_default_fonts(prs, ea_name: str, latin_name: str | None = None) -> None:
    """把演示文稿**主题字体方案**（theme1.xml 的 majorFont/minorFont）统一设成目标字体——
    「所有出现的文字默认字体都要用微软雅黑 Light」（用户 2026-07-03）的**根**：
    python-pptx 空白模板的主题里 `<a:ea typeface=""/>` 且带 `<a:font script="Hans" typeface="宋体"/>`，
    任何没显式带 a:ea 的中文（表格/图表/日后在 PowerPoint 里续编辑新打的字）都会回落成宋体。
    这里把 latin/ea/cs 与 Hans/Hant 两条中文 script 兜底一起改掉，默认即雅黑 Light；
    其它文种（日/韩/阿拉伯…）的 script 兜底原样保留。任何异常只跳过（run 级已显式设字体兜底，绝不因此崩）。"""
    try:
        import re as _re
        from xml.sax.saxutils import escape as _xesc

        from pptx.opc.constants import RELATIONSHIP_TYPE as _RT

        ea_name = _xesc(ea_name, {'"': "&quot;"})  # 进 XML 属性位，转义护住（正常字体名不含特殊符，双保险）
        lat = _xesc(((latin_name or "").strip()), {'"': "&quot;"}) or ea_name
        seen = set()
        for master in prs.slide_masters:
            part = master.part.part_related_by(_RT.THEME)
            if id(part) in seen:  # 多母版共用同一主题部件时只改一次
                continue
            seen.add(id(part))
            blob = part.blob
            if not isinstance(blob, bytes):
                continue
            xml = blob.decode("utf-8")

            def _one_scheme(m: "_re.Match[str]") -> str:
                seg = m.group(0)
                seg = _re.sub(r'(<a:latin typeface=")[^"]*(")', r"\g<1>%s\g<2>" % lat, seg)
                seg = _re.sub(r'(<a:ea typeface=")[^"]*(")', r"\g<1>%s\g<2>" % ea_name, seg)
                seg = _re.sub(r'(<a:cs typeface=")[^"]*(")', r"\g<1>%s\g<2>" % ea_name, seg)
                seg = _re.sub(r'(<a:font script="Han[st]" typeface=")[^"]*(")', r"\g<1>%s\g<2>" % ea_name, seg)
                return seg

            new_xml = _re.sub(r"<a:(?:major|minor)Font>.*?</a:(?:major|minor)Font>", _one_scheme, xml, flags=_re.S)
            if new_xml != xml:
                part._blob = new_xml.encode("utf-8")
    except Exception:  # noqa: BLE001 主题字体设不上也不崩——正文/表格/图表 run 级均已显式三通道设字体
        pass








# 正则只负责"按分隔符切两半"，长度过滤交给 _stat_split 里的显示宽度闸（值 _disp_len≤10、说明 _disp_len≤22）。
# 左侧不再压"字符数"上限（曾写死 .{1,10}），因为字符数比显示宽度更严：如"净利润 8600 万元"共 11 字，
# 但显示宽度只有 8.3（西文/数字算半宽），本该过闸却被字符上限误挡→整页退化成普通要点、丢掉大数字卡。用 .+? 非贪婪，切分点与旧写法完全一致。
# "紧凑纯数值"：正号? + 至多6位数字 + 可选小数 + 可选"+"(多/以上) + **可选一个空格** + 至多3个非空白尾字符（单位如 %/年/万/吨/项/家）。
# 让"成本下降：30%""减碳：1200吨"这类**标签在前、数值在后**的常见中文写法也享受大数字卡；
# **可选 + 与单个空格**＝让"服务客户：1200+ 家""好评率：98 %""营收：3.5 亿元"这种带"+"或数字与单位间留空格的自然写法也认（这类很常见、原先因空格被漏判）。
# 仍用"≤6 位数字 + 尾巴≤3 字"挡住电话/长串（13800138000）、含词短语（拥有50项专利）、"7×24小时"等误判（多串/长尾仍排除）。
# 纯年份（1900–2099，可带"年"）＝时间标签、**不是统计数字**：用来挡住"2024 年：完成 A 轮融资""2024 年：1.2 亿"
# 这种"年份前缀＋事件/数值"被误当大数字卡、把年份当成主角喧宾夺主（一排 2024/2025/2026 大字、真正的成就/数值反成小字）。








# 「标签 + 百分比」——完成度环形仪表盘专用（"完成度：85%""华东 92%"）：百分比须在末尾、值域 0..100。




# 「维度 + 分值」——能力雷达图专用（"沟通能力 8""专业技术 9分"）：末尾是纯分值(可带"分/点/pts")、值域 0..100。
# 刻意**拒绝**尾随百分号——那是完成度环(_pct_split)的活，两个排版各管各、绝不互抢。




# 「类别 + 占比/数值」——构成饼图专用（"华东 35%""线上 60""渠道 A 120万"）：末尾是正数值(可带 % 或常见单位)、类别名不过长。




# 「时段 + 数值」——趋势折线图专用（"1月 120""Q1 320""2024年 3.5"）：末尾是数值(可正可负·带 % 或单位)、时段名不过长。
# 刻意用**不含连字符**的分隔类，好让负数（"1月 -5"）的负号跟着数值走、不被当分隔符吃掉。




# 「起-止」区间连接符——甘特图专用（第1-2周 / 3月～6月 / Q1-Q3 / 2020至2023年）：值部里须出现其一才算工期段，
# 借此把"投入3人5天""好评率98分"这类**两数字但非区间**的写法挡在外（绝不误当工期条）。
























def page_bullet_formats(bullets):
    """给三栏在线编辑回填**一页每条要点**的数字卡/对比条只读标记（'stat'｜'bar'｜''），返回与入参 bullets **等长**、
    逐条对齐的列表——让灰标签与「能否配图标」随手打字**实时准**，而不是沿用载入那一刻的旧判定（改了文字标签却不动、
    或把数字卡改回普通句后仍配不了图标）。同一逻辑只在引擎一处，绝不让前端另写一套启发式而与真实渲染漂移。

    忠实镜像渲染管线（_parse_outline 逐行落点 + _fold_subbullets 折叠）——直接**复用**引擎那条折叠规则、不另写一份：
      · strong 小标题（写作「### 文字」）从不判数字卡/对比条；其余要点先判数字卡(_stat_split)、再判对比条(_bar_split)；
      · **二级要点(level≥1)会被并进上一条一级要点**（父非数字卡/条形时）→ 被并走的子条**不独立成卡**（标记 ''），
        与真实渲染一致（否则编辑里给二级要点标个『对比条』、渲出来却并进父条没这张卡，就又是所见非所得）；
      · 空文字要点 pages_to_markdown 直接跳过、不成条 → 标记 ''、且不参与折叠（与渲染一致）。
    """
    prepared = []  # 复刻 _parse_outline 落点：给每条非空要点带上 _src（源下标）与自身 stat/bar，再交**同一条** _fold_subbullets 折叠
    for i, b in enumerate(bullets or []):
        if isinstance(b, dict):
            text = (b.get("text") or "").strip()
            strong = bool(b.get("strong"))
            try:
                lvl = int(b.get("level", 0) or 0)
            except (TypeError, ValueError):
                lvl = 0
        else:  # 容错：纯字符串要点（与 pages_to_markdown 一致当普通一级要点）
            text, strong, lvl = str(b or "").strip(), False, 0
        if not text:
            continue  # 空文字：渲染里直接跳过、不成条、不参与折叠
        nb = {"text": text, "level": lvl, "_src": i}
        if strong and lvl <= 0:
            nb["strong"] = True  # 写作「### 文字」→ 小标题，往返里从不判数字卡/对比条
        elif _stat_split(text):
            nb["stat"] = True    # 只需真值：_fold_subbullets 只看 get("stat"/"bar") 真假；回读也只看真假
        elif _bar_split(text):
            nb["bar"] = True
        prepared.append(nb)
    folded = _fold_subbullets(prepared)  # ← 复用引擎同一条折叠：被并走的子条不在 folded 里、其 _src 自然回落 ''
    res = ["" for _ in (bullets or [])]
    for fb in folded:
        src = fb.get("_src")
        if isinstance(src, int) and 0 <= src < len(res):
            res[src] = "stat" if fb.get("stat") else ("bar" if fb.get("bar") else "")
    return res



# ── 表格族：2026-08-24 等价拆出到 pptxtables.py（逐字节未动），此处原样再导出——
from .pptxtables import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    _flatten_md_tables, _extract_tables, _table_rows_per_page, _split_table_rows,
)



# ── 图表族：2026-08-24 等价拆出到 pptxchart.py（逐字节未动），此处原样再导出——
from .pptxchart import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    _CHART_TYPE_ALIAS, _CHART_META_TYPE, _CHART_META_TITLE, _CHART_META_CATS,
    _chart_numbers, _split_cats, _combo_num_format, _graft_combo_line,
    _apply_slide_transition, _parse_chart_spec, _extract_charts,
)

# ── 版式族：2026-08-24 等价拆出到 pptxlayout.py（第五族·逐字节未动），此处原样再导出——
from .pptxlayout import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    _md_line, _strip_cover_label, _COVER_LABEL_RE,
    _LAYOUT_CATALOG, _LAYOUT_ALIASES, _LAYOUT_CANON_DISPLAY, _LAYOUT_WORD_SEP_RE,
    _canon_forced, _sync_catalog_aliases, ppt_layout_catalog, ppt_style_catalog,
    _layout_display_name, annotate_pages_layout, _looks_like_layout_word, _decide_layout,
    _diversify_generic_layouts, _parse_outline, coalesce_reparsed_sections,
    _VARIETY_POOL, _VARIETY_SOURCES, _VARIETY_RECENT_WINDOW,
)




# —————————————————————————————————————————————————————————————————————————————
# 「右击下载卡·PPT 在线编辑」引擎支撑（P0 最短闭环）。全是**新增**能力：逆序列化 + 老 PPT 还原，
# 与既有生成路径**完全解耦**（不被任何生成函数调用）——对既有 PPT 出稿逐字节零回归。
# 编辑范式＝改「产生这份 PPT 的内容大纲」，再用同一套 markdown_to_pptx 整份重渲染（不做逐像素改 .pptx）。

# ── PPT 读取/转换族：2026-08-24 等价拆出到 pptxread.py（逐字节未动），此处原样再导出——
from .pptxread import (  # noqa: F401  原样再导出（保持 pptxgen.XXX 访问面不变）
    _ppt_num_str, _pages_table_to_md, _pages_chart_to_md, pages_to_markdown,
    _pptx_chart_type_name, _nice_axis, _pptx_chart_spec, _is_page_number_footer,
    extract_pptx_outline, _pptx_oneline, _as_presentation, _TOC_TITLES, _CLOSING_TITLES,
)
from . import docimages  # T128·四格式嵌图的单一真源（配图的取图/尺寸只此一处，四个格式一字不差）


def _full_bleed_blob(shapes, W, H):
    """在一页里找**满幅背景图片**（引擎每页用 place_cover_picture(slide,0,0,W,H,img) 铺的那张：定位≈(0,0)、尺寸≈整页），
    返回其 shape.image.blob（**原始整图**，与首次生成喂进去的分毫不差——裁切只是显示属性，重贴时按同一 cover 逻辑还原）。
    背景在 paint_bg 里**最先**添加，故按文档顺序取到的第一张满幅图即背景；内容配图都落在具体半区、不会满幅命中（不误取）。
    没有满幅图（极少见：整套没配图 / 纯排版页）返回 None。递归进组合形状，任何单个 shape 异常都跳过、绝不连累整页。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    tx, ty = W * 0.02, H * 0.02  # 允许 2% 位置误差（Emu(0) 本是精确 0，此处从宽兜底）
    for sh in shapes:
        try:
            if sh.shape_type == MSO_SHAPE_TYPE.GROUP:
                b = _full_bleed_blob(sh.shapes, W, H)
                if b:
                    return b
                continue
        except Exception:  # noqa: BLE001
            pass
        try:
            if sh.shape_type != MSO_SHAPE_TYPE.PICTURE:
                continue
            x, y, w, h = abs(int(sh.left)), abs(int(sh.top)), int(sh.width), int(sh.height)
        except Exception:  # noqa: BLE001
            continue
        if x <= tx and y <= ty and w >= W * 0.94 and h >= H * 0.94:
            try:
                return sh.image.blob
            except Exception:  # noqa: BLE001
                continue
    return None


def _slide_stats(slide):
    """逐页统计（title, 段落总数, 有表, 有图, 有正文）——镜像 extract_pptx_outline 的判页口径，供角色推断/薄封面判定共用。
    title＝最靠上文本块的首段；有正文＝标题块首段之外还有别的段落、或有表格/图表（＝该页在 extract 里会成为一张可编辑内容页）。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    texts = []  # (top, [非空段落文本…])
    flags = {"table": False, "chart": False}

    def _walk(shs):
        for sh in shs:
            try:
                if sh.shape_type == MSO_SHAPE_TYPE.GROUP:
                    _walk(sh.shapes)
                    continue
            except Exception:  # noqa: BLE001
                pass
            if getattr(sh, "has_table", False):
                flags["table"] = True
                continue
            if getattr(sh, "has_chart", False):
                flags["chart"] = True
                continue
            if not getattr(sh, "has_text_frame", False):
                continue
            tf = sh.text_frame
            if not (tf.text or "").strip():
                continue
            if _is_page_number_footer(_pptx_oneline(tf.text)):
                continue  # 右下角页码页脚是装饰、不算内容（与 extract 同口径）
            try:
                top = int(sh.top)
            except (TypeError, ValueError):
                top = 10 ** 12
            paras = []
            for para in tf.paragraphs:
                pt = _pptx_oneline("".join(r.text for r in para.runs) or para.text)
                if pt:
                    paras.append(pt)
            if paras:
                texts.append((top, paras))

    _walk(slide.shapes)
    texts.sort(key=lambda z: z[0])
    total = sum(len(p) for _, p in texts)
    title = texts[0][1][0] if texts else ""
    body = (total - (1 if texts else 0)) > 0 or flags["table"] or flags["chart"]
    return title, total, flags["table"], flags["chart"], body


def _page_backgrounds(seq, titles, pages):
    """按实体内容页匹配背景。增删或重排时优先跟随标题及其出现次数，重命名沿用剩余同位图。"""
    if not seq or not titles or len(seq) != len(titles):
        return seq
    from collections import defaultdict, deque
    by_title = defaultdict(deque)
    for i, title in enumerate(titles):
        if title:
            by_title[title.strip()].append(i)
    match = []
    for page in pages:
        choices = by_title[(page.get("title") or "").strip()]
        match.append(choices.popleft() if choices else None)
    used = set(match)
    if len(seq) == len(pages):
        for i, old in enumerate(match):
            if old is None and i not in used:
                match[i] = i
    return [seq[k] if k is not None else None for k in match]


def extract_pptx_backgrounds(src) -> dict:
    """从**已生成的成品 .pptx** 反读出「整套背景图」，供「PPT 在线编辑·在成品基础上改」复用（喂回 markdown_to_pptx 的 reuse_images）。
    两套键：
      · illus（按**页标题**归键·向后兼容兜底）：首页满幅图＝封面背景；其余页满幅图按其标题入 illus；同标题多页会**合并成一张**。
      · illus_seq（按**内容页位置**逐页留底·主）：与 infer_preview_roles / extract_pptx_outline 的 content 序 **1:1**——
        第 k 张内容幻灯片的满幅背景放在 illus_seq[k]。**同标题的两页各自保存自己的背景、绝不按标题合并**，
        这样「重绘只动被选这一页、绝不连累同标题的另一页」（用户 2026-07-09），且**持久**：日后再反读仍按位置各读各的。
    编辑时没改结构的页照原位/原标题命中原背景（背景分毫不变、不再生图）；改了标题/新增页则由 markdown_to_pptx 的兜底回填补图。
    返回 {"cover": bytes|None, "illus": {页标题: bytes}, "illus_seq": [bytes|None, …]}；接受 Presentation/字节/路径。
    缺 python-pptx 抛 ImportError 由调用方降级。"""
    prs = _as_presentation(src)
    try:
        W, H = int(prs.slide_width), int(prs.slide_height)
    except Exception:  # noqa: BLE001
        W, H = SLIDE_W, SLIDE_H
    cover = None
    illus: dict = {}
    blobs, titles = [], []
    for si, slide in enumerate(prs.slides):
        try:
            blob = _full_bleed_blob(slide.shapes, W, H)
        except Exception:  # noqa: BLE001
            blob = None
        blobs.append(blob)
        try:
            title = _slide_stats(slide)[0] or ""
        except Exception:  # noqa: BLE001
            title = ""
        titles.append(title)
        if si == 0:
            cover = blob
            continue
        if not blob:
            continue
        if title and title not in illus:
            illus[title] = blob
    # —— 逐「内容页」背景（按放映内容序·主键）：镜像 infer_preview_roles 的 content 分类，逐张内容幻灯片留下自己的满幅背景，
    #    同标题两页各占一格、互不覆盖——供 markdown_to_pptx 按**位置**回贴、重绘只换被选那个位次（别页分毫不动）。
    #    抽不到角色 / 角色条数与幻灯片对不上（罕见·老 PPT）→ 不给 seq，自动回落按标题的 illus（逐字节零回归）。
    try:
        roles = infer_preview_roles(prs)
        ids = [i for i, role in enumerate(roles) if (role or {}).get("role") == "content"] if len(roles) == len(blobs) else []
    except Exception:  # noqa: BLE001
        ids = []
    illus_seq = [blobs[i] for i in ids]
    return {"cover": cover, "illus": illus, "illus_seq": illus_seq, "illus_titles": [titles[i] for i in ids]}


def infer_preview_roles(src) -> list:
    """把**已生成的成品 .pptx** 逐页推断成「三栏在线编辑」用的角色清单（与真实渲染时 role_sink 同形），
    供「首屏直读成品」时缩略图↔可编辑源页精确回指。规则镜像 extract_pptx_outline：
      · 首页若是"薄封面"（文本≤3 段、无表无图）＝cover；
      · 标题命中目录/结尾词＝toc/closing（系统页、不可编辑，pageIdxOfSlide 会回 -1）；
      · 只有标题没正文的过渡页也归 toc（extract 会丢掉它、无可编辑页，不占 content 序号）；
      · 其余＝content，section 顺序自增——与 extract 出来的可编辑内容页 **1:1 对齐**（第 k 张内容页 ⇢ 第 k 页可编辑源内容）。
    返回 [{"role":...}, …]，长度与 prs.slides **严格 1:1**（前端按下标取角色）。接受 Presentation/字节/路径。"""
    prs = _as_presentation(src)
    slides = list(prs.slides)
    start = 0
    if slides:
        t0, tot0, tb0, tc0, _ = _slide_stats(slides[0])
        if t0 and not tb0 and not tc0 and tot0 <= 3:
            start = 1  # 首页确是薄封面 → 跳过、不占内容页（与 extract 同口径）
    roles: list = []
    sec = 0
    for i, slide in enumerate(slides):
        if i < start:
            roles.append({"role": "cover"})
            continue
        title, _tot, _htab, _hchart, hbody = _slide_stats(slide)
        t = (title or "").strip()
        low = t.lower()
        if t in _TOC_TITLES or low in _TOC_TITLES:
            roles.append({"role": "toc"})
            continue
        if t in _CLOSING_TITLES or low in _CLOSING_TITLES:
            roles.append({"role": "closing"})
            continue
        if not hbody:
            roles.append({"role": "toc"})  # 只有标题没内容的过渡页：系统页、不可编辑、不占 content 序号
            continue
        roles.append({"role": "content", "section": sec, "first": True})
        sec += 1
    # 兜底：整套一张 content 都没判出的极端老 PPT → 首页封面/末页结尾/中间内容顺序（与前端 roleAt 兜底同口径，绝不错乱）。
    if len(slides) > 2 and not any(r.get("role") == "content" for r in roles):
        n = len(slides)
        roles = [
            {"role": "cover"} if i == 0 else
            {"role": "closing"} if i == n - 1 else
            {"role": "content", "section": i - 1, "first": True}
            for i in range(n)
        ]
    return roles


# 图示版式（辐射/循环/同心圆/维恩）里，圆/环内**直接容得下的短标签**上限（显示宽度）：≤ 此值就整条放进形状里，
# 更长的一律「形状内只放序号标记①②③ + 全文落底部图例」——绝不硬塞进小圆里缩成看不清（用户 2026-07-02 issue5）。
_CIRCLE_LABEL_MAX = 8
_CIRCLE_NUMS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮"


def _compress_label(text, max_len=6.0):
    """把一句长文压成形状内放得下的**精简短标题**（用户 2026-07-30 明令：形状里绝不只留光秃秃序号，
    文字太长就总结压缩、绝不能拿数字编号代替文字让用户去图例里猜）：按显示宽截取前 max_len，
    尾巴不留半句标点；全文仍一字不落进底部图例（§5d 不丢数据）。空串原样返回。"""
    t = re.sub(r"\s+", " ", str(text or "").strip())
    if not t:
        return ""
    if _disp_len(t) <= max_len:
        return t
    out, used = [], 0.0
    for ch in t:
        cw = _disp_len(ch)
        if used + cw > max_len:
            break
        out.append(ch)
        used += cw
    s = "".join(out).rstrip("，。、；：,.;:　 ")  # 收刀处不留半个标点
    return s or t[:1]


def _diagram_item(p, idx):
    """把一条要点判成「形状内放什么 / 图例里补什么」，返回 (形状内标签, 图例说明, strong)；非法/空要点回 None。
    三种情形（用户 2026-07-02 issue5＝文字别溢出形状、又别无限缩小看不清）：
      ① 「标签：说明」→ (标签, 说明)：形状放短标签、图例补说明（原有行为，零回归）；
      ② 纯短标签(显示宽 ≤ _CIRCLE_LABEL_MAX) → (标签, "")：直接整条放进形状、不进图例（大图清爽）；
      ③ 纯长标签(无冒号但过长) → (序号＋精简标题, 全文)：形状里放「① 提升效率」这类**序号带内容梗概**
         （用户 2026-07-30：绝不放光秃秃数字让人去图例里猜），全文落底部图例（不丢数据、不撑爆圆）。"""
    if not isinstance(p, dict):
        return None
    text = (p.get("text", "") or "").strip()
    strong = bool(p.get("strong"))
    head, body = _label_split(text)
    if head and body:                       # ① 标签：说明
        return head.strip(), body.strip(), strong
    if not text:
        return None
    if _disp_len(text) <= _CIRCLE_LABEL_MAX:  # ② 纯短标签
        return text, "", strong
    num = _CIRCLE_NUMS[idx] if 0 <= idx < len(_CIRCLE_NUMS) else f"{idx + 1}"  # ③ 纯长标签 → 序号＋精简标题，全文入图例
    short = _compress_label(text)
    return (f"{num} {short}" if short else num), text, strong


def _diagram_descs(points):
    """从要点萃取 [(标签, 说明, strong)]，**仅当至少一项确有说明**（冒号说明或"长标签的全文"）时才返回，否则返回 []。
    用于中心辐射 / 循环 / 同心圆 / 维恩这类"圈/环里只放得下短标签"的图示版式：圈内放短标签/序号，
    底部统一图例把说明或长标签全文补齐——绝不把用户写的内容悄悄丢掉、也绝不把长句硬塞进小圆缩成看不清
    （§5d 绝不丢数据 + 用户 2026-07-02 issue5）；全是无说明的纯短标签则返回 []，图示只画圈、不加图例（大图清爽、零回归）。"""
    out, any_desc = [], False
    dpts = [p for p in (points or []) if isinstance(p, dict)]
    for idx, p in enumerate(dpts):
        it = _diagram_item(p, idx)
        if not it:
            continue
        lab, desc, strong = it
        if not lab and not desc:
            continue
        # 情形③的形状标签是「序号＋精简标题」，图例里只留序号即可——精简标题是全文的头几个字，
        # 照抄会渲成「① 提升效率：提升效率是……」这种复读（精简标题只在形状里起梗概作用）。
        if desc and " " in lab:
            head, _, tail = lab.partition(" ")
            if tail and desc.startswith(tail):
                lab = head
        out.append((lab, desc, strong))
        if desc:
            any_desc = True
    return out if any_desc else []


def _legend_strip_h(n, body_h):
    """图示底部图例所占高度（EMU）：项数 → 列数（≥4 两列、否则单列）→ 行数 → 每行容 ~2 行小字；
    并夹一个安全上限（不超过版心 0.42），保证上方图形至少留 ~58% 高度、绝不被图例挤扁。"""
    n = max(1, int(n))
    cols = 2 if n >= 4 else 1
    rows = (n + cols - 1) // cols
    per = 330000  # 每行 ≈ 两行 11pt 文字 + 行距
    return min(rows * per, int(body_h * 0.42))


def markdown_to_pptx(
    title: str, md: str, style: str | None = None, with_images: bool = True, use_logo: bool = False,
    brand_hex: str | None = None, brand_font_zh: str | None = None, brand_font_en: str | None = None,
    role_sink: "list | None" = None, reuse_images: "dict | None" = None,
    regen_titles: "set | list | None" = None, regen_cover: bool = False,
    regen_indices: "set | list | None" = None,
    skip_toc: bool = False,
    cover_align: str = "auto",
    cover_logo: bool = False,
) -> bytes:
    """Markdown → .pptx 字节（篇22 P1+P2）。需 python-pptx；缺库则抛 ImportError 由调用方降级。

    style：用户指定的整体风格（空＝默认深蓝科技）；with_images：是否生图配背景；
    use_logo：是否启用上传的 LOGO 品牌色（取品牌主色做全套色板 + 封面放 LOGO，§四）。
    reuse_images：{"cover": bytes|None, "illus": {页标题: bytes}}——「PPT 在线编辑」专用：直接**复用原成品 PPT 已
      生成好的整套背景图**（按页标题回指），**绝不再调用 generate_all**（背景图分毫不变、不重生成、不花钱、确定性）；
      其余排版与首次生成走**同一套** paint_bg / 版式逻辑，做到「在成品 PPT 基础上改文字、背景图纹丝不动」。给了它就
      压过 with_images（有现成图就贴），None ＝ 走原有生图/纯排版路径（逐字节零回归）。
    regen_indices / regen_titles / regen_cover：「重绘这一页背景」（用户 2026-07-09）——**只**给被点的那一页现场重新生成
      一张新背景、其余整套**分毫不动**（仍复用原成品图·不重生·不花钱）。
      · regen_indices＝要重绘的**内容节序号**集合（0 基·与 role_sink 的 section / illus_seq 位置同口径）——**主键·页级精确**：
        同标题的两页各占一个节序号，重绘一页绝不连累另一页（这正是本次修的病：按标题重绘会把同标题的两页一起换）。
      · regen_titles＝要重绘的内容页**标题**集合——**兼容键**：内部把标题解析成其所在节序号再重绘，同标题多页则整组一起换。
      · regen_cover＝重绘封面/目录/结尾共用的封面背景。
      被点的节各自现场新生成、写进一张**只覆盖那个位次**的临时表，绝不回写共享底（illus/illus_seq），故绝不串页。
      仅在给了 reuse_images（在成品上改）且配了生图模型时才生；没配生图模型或生成失败则维持复用图、如实不改（绝不弄丢原背景）。
      默认空集/False ＝逐字节零回归（既有编辑/导出路径不受影响）。
    模块 E（开发文档 §7.3）品牌风格令牌（由 make_document 在出稿入口从 brandstyle.doc_tokens() 取来下传，落点单一）：
      · brand_hex：配置的品牌主色 '#RRGGBB'（最权威，压过 LOGO 取色 / style hex / 命名主题）→ 派生整套专属配色；
      · brand_font_zh / brand_font_en：品牌中/西文字体令牌。三者皆 None ＝ 品牌未启用 ＝ 逐字节零回归。
    skip_toc：删掉「目录页」（用户 2026-07-12「目录页也可以删除」）——目录页本由系统按 ≥2 节自动排；置 True ＝这份**不生成**
      目录页（其余封面/内容/结尾照旧、逐页角色里也不再有 toc）。默认 False ＝维持自动生成、逐字节零回归。只影响本份生成，不改任何模板。
    cover_align：封面（第一页）标题的排版（用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」）——
      "left"＝标题/鎏金条/眉题一起靠左、"center"＝居中、"right"＝靠右；显式指定就**盖过**引擎按背景重心的自动判断。
      默认 "auto" ＝维持原自动判断（长标题落背景干净的一侧、短标题居中）、逐字节零回归。在线编辑选中封面右键即可切。
    role_sink：可选的「逐页角色」收集器（供三栏在线编辑把缩略图↔可编辑页精确对上号）。传入一个 list，本函数会在**真正
      add_slide 的每个位点**按放映顺序追加一条 {"role": cover|toc|content|closing, ...}——content 页带 "section"（0 基
      的源大纲节序号，长内容拆成多页时同一 section 会出现多条）与 "first"（是否该节首张）。**唯一真源＝真实渲染循环**，
      与版面清单逐页 1:1 对齐、绝不漂移。默认 None ＝ 不收集 ＝ 输出与既往**逐字节一致**（导出/生成路径零影响）。
    """
    global _ACTIVE_FONT, _ACTIVE_FONT_LATIN
    # 品牌字体令牌：每次调用按令牌设置模块级当前字体（缺则回默认 FONT）。每条消息一个进程、无并发；
    # 且每次进来都重设，故多次调用（带/不带品牌）互不串。
    _ACTIVE_FONT = (brand_font_zh or "").strip() or FONT
    _ACTIVE_FONT_LATIN = (brand_font_en or "").strip() or None
    import io

    from pptx import Presentation
    from pptx.util import Emu, Pt
    from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.oxml.ns import qn
    from pptx.chart.data import CategoryChartData  # 原生图表（F1-1）
    from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION, XL_LABEL_POSITION

    from .docgen import _set_new_office_properties, _title_and_body
    from . import ppt_assets
    from . import ppt_icons  # 语义金色图标（替代数字编号，参照母版）

    # T128·一次性预解析：`![说明](位置)` 的图在这里一次取回（取不到的就地改写成回退文字并记进回执台账），
    # 后面 _parse_outline / render_content_page 只从 pool 拿字节——渲染层零 I/O，绝不会渲出一页空白。
    md, _img_pool = docimages.resolve_all(md or "")
    docimages.set_pool(_img_pool)
    # 标题去掉结尾的"PPT/演示文稿/幻灯片"等文件性后缀（用户常说"做个XX的PPT"，封面别带"PPT"）——由 _title_and_body 里与 Word / PDF
    # 同一个函数去（2026-09-27 本机自检 F-10：这里原先另有一套「零分隔也剪」的规则，把「自检-测试演示」剪成「自检-测试」）。
    title, md = _title_and_body(title, md)
    outline = _parse_outline(title, md)

    prs = Presentation()
    _set_new_office_properties(prs.core_properties, outline.get("title") or title)
    # 主题默认字体＝当前字体（默认微软雅黑 Light / 配了品牌字体＝品牌字体）——python-pptx 空白模板主题里
    # ea 为空且 script Hans 兜底是宋体，任何漏设 a:ea 的中文（表格/图表/用户日后续编辑新打的字）都会变宋体；
    # 从主题这一层钉死「所有出现的文字默认字体」（用户 2026-07-03 表格宋体 bug 的根治之一）。
    _set_theme_default_fonts(prs, _ACTIVE_FONT, _ACTIVE_FONT_LATIN)
    prs.slide_width = Emu(SLIDE_W)  # 16:9
    prs.slide_height = Emu(SLIDE_H)
    W, H = SLIDE_W, SLIDE_H  # 与拆页行数估算共用同一几何（模块常量 MARGIN_X/MARGIN_Y）
    blank = prs.slide_layouts[6]  # 空白版式：所有元素显式定位（确定性排版）

    # —— P2 生图：封面/章节/结尾共用一张"视觉强"的背景图；内容页改用「干净深蓝底 + 每节贴题配图（左图右文）」，
    #    避免"通用背景压在文字下、与内容不搭"。**整套素材一次并发生成**（远程模型 3 路并发、本地串行），
    #    按节复用（同节同图、一致且省张数）。失败则退化为满幅卡片（绝不交白卷）。
    # LOGO 品牌色（§四）：用户要用 LOGO 时启用品牌色——生图朝品牌色靠、整套色板直接取品牌色（压过"从配图取色"）。
    brand_on = bool(use_logo and ppt_assets.has_logo())
    ppt_assets.activate_brand(brand_on)

    # 用户在 style 里点名「品牌主色」十六进制（F8-1 品牌色）→ 整套以该色为强调色的专属配色（深浅按文档/风格定）。
    # 真传了 LOGO（brand_on）则用 LOGO 色、优先级更高；没传 LOGO 才看 style 里写的品牌色 hex。
    brand_rgb = None if brand_on else _brand_color_from_style(style)

    # 模块 E（开发文档 §7.3）：后端「品牌风格」配置下发的品牌主色 brand_hex（由 make_document 在出稿入口下传）——
    # **最权威**，压过 LOGO 取色 / style hex / 命名主题。它是后台配置的官方标准色，比从 LOGO 像素估色更准更稳。
    # None ＝ 品牌未启用或没配主色 ＝ 走原有优先级（逐字节零回归）。
    _me_brand_rgb = _hex_rgb(brand_hex)

    # 命名主题（F2-1 主题扩充）：用户在 style 里**点名**配色/行业/调性（如「黑金」「科技青」「清新健康」「中式雅致」）→
    # 整套切到该精选主题（压过默认深/浅）。没点名（或要用 LOGO/品牌色 hex/模块E品牌主色）→ picked=None，照旧走下面
    # 「按文档类型自动深/浅」那条路，输出与既往**逐字节一致**（零回归）。
    picked = None if (brand_on or brand_rgb or _me_brand_rgb) else _pick_theme(title, md, style)

    # 先定主题深浅（只看 LOGO/命名主题/标题/风格，不依赖配图）。**逐页配图无论深浅主题都要保留**（用户 2026-06-11 明确：
    # 逐页配图要保留的）——故整套照常生图，浅色主题也照样**渲染逐页配图**（见 render_content_page 的 has_img）。
    LIGHT = (not brand_on) and (picked["light"] if picked else _wants_light(title, md, style))
    ppt_assets.set_light(LIGHT)  # 让逐页配图调色板随主题：浅色→蓝+冷淡浅调(与浅底蓝调 UI 同色系)、深色→深蓝鎏金

    do_images = bool(with_images and ppt_assets.available())
    cover_bg = None
    _illus_map: dict = {}
    _illus_seq: list = []           # 逐内容页背景（按位置·同标题两页各自留底）——见 extract_pptx_backgrounds
    _regen_fresh_by_sec: dict = {}  # 「重绘这一页」现场新生成的背景：键＝内容节序号（0 基）、**只**覆盖被点的那个位次
    _reuse = reuse_images if isinstance(reuse_images, dict) else None
    if _reuse is not None and (_reuse.get("cover") or _reuse.get("illus") or _reuse.get("illus_seq")):
        # —— PPT 在线编辑「在成品基础上改」：复用**原成品 PPT 已生成好的整套背景图**，**绝不重新调用 generate_all**
        #    （背景图分毫不变、不花钱、确定性）——其余排版与首次生成完全同一套。两套键：
        #    illus_seq（按内容页**位置**·主键·同标题两页各自留底）＞ illus（按标题·向后兼容兜底·改了标题/新增页回落封面图）。
        cover_bg = _reuse.get("cover") or None
        _illus_map = dict(_reuse.get("illus") or {})
        _illus_seq = _page_backgrounds(_reuse.get("illus_seq") or [], _reuse.get("illus_titles"), outline["pages"])
        do_images = True  # 有现成图就走贴图路径（paint_bg 铺全幅背景图 + 遮罩），与首次生成逐页一致
        # —— 「重绘这一页背景」（用户 2026-07-09）：只给被点的那一页现场重新生成一张新背景，其余整套**分毫不动**——
        #    仍复用原成品图（不重生、不花钱）。统一走**内容节序号**：regen_indices（主·页级精确，同标题两页各占一号、绝不串）
        #    与 regen_titles（兼容·把标题解析成其节序号）都并进 _regen_idx；被点的节各生一张新图、只写进 _regen_fresh_by_sec
        #    （绝不回写共享底 illus/illus_seq，故绝不连累别页）。配了生图模型才生；没配或生成失败则维持复用图、如实不改。
        _regen_idx: set = set()
        for _v in (regen_indices or []):
            try:
                _regen_idx.add(int(_v))
            except (TypeError, ValueError):
                continue
        _regen_t = set(t for t in (regen_titles or []) if (t or "").strip())
        if (_regen_idx or _regen_t or regen_cover) and ppt_assets.available():
            _all_titles = [pg["title"] for pg in outline["pages"]]
            if regen_cover:
                # 封面/目录/结尾共用的封面背景：按整份主题（取前几页标题）重画一张，与首次生成封面同口径。
                _deck_theme = ppt_assets.cover_theme(outline.get("title"), _all_titles)
                _fresh_cover = ppt_assets.background("cover", style, theme=_deck_theme)
                if _fresh_cover:
                    cover_bg = _fresh_cover
            # 一趟扫内容页、跟踪内容节序号 _so：命中（节序号在 regen_indices，或标题在 regen_titles）的节各生一张新图，
            # 只在该节首张时生一次（拆多页时同节复用同一张），喂更完整的该页主题文本 + 左右交替 zone，与首次生成逐页同口径。
            _so = -1
            for _i, _pg in enumerate(outline["pages"]):
                if not _pg.get("section_first"):
                    continue
                _so += 1
                if (_so in _regen_idx) or (_pg["title"] and _pg["title"] in _regen_t):
                    _fresh = ppt_assets.illustration(
                        ppt_assets.slide_theme(outline.get("title"), _page_theme_text(_pg)), style, zone=("right" if _i % 2 == 0 else "left"))
                    if _fresh:
                        _regen_fresh_by_sec[_so] = _fresh
    elif do_images:
        # 逐页主题 = 每页**标题**：让每页背景与**该页**文字内容契合（用户 2026-06-26「每一页背景图更要和该页 PPT 的文字内容完全契合」）；
        # 再给每页一个"文字落哪侧"的提示(左右交替→整套版面有节奏)，让画面在那侧留"安静但仍精细"的真实区域、与版式一次成型融合。
        # （排版层 _calm_side 还会按真实出图再校准卡片落哪半，双保险地把"背景+文字"焊成一个整体。）
        _page_topics = [pg["title"] for pg in outline["pages"]]
        # 逐页**画面主题文本**＝标题＋该页要点关键词：真正喂进生图提示词、让背景随该页内容定制（用户 2026-07-02 issue1）。
        # illus_map 的**键**仍是标题（与下方 illus_for 对齐），只是背景图按更完整的主题文本来生。
        _page_themes = [_page_theme_text(pg) for pg in outline["pages"]]
        _zones = ["right" if i % 2 == 0 else "left" for i in range(len(_page_topics))]
        cover_bg, _illus_map = ppt_assets.generate_all(style, _page_topics, _zones, page_themes=_page_themes, deck_title=outline.get("title"))

    # —— 色板：模块E品牌主色＞LOGO品牌色＞style品牌色＞命名主题＞浅色专业／深色大气（LIGHT 已在上面定好）。
    #    下面所有嵌套排版函数都闭包引用 NAVY/NAVY_HI/GOLD/TEXT_LIGHT/CREAM/MUTED/CARD_*/LIGHT，这里改写成本地值即全图层跟随。
    if _me_brand_rgb:
        # 模块E（§7.3）后台品牌主色：派生整套专属配色，压过 LOGO 取色（LOGO 仍照常合成到封面，只是配色用更准的官方色）。
        pal = _brand_palette(_me_brand_rgb, LIGHT) or (dict(_LIGHT) if LIGHT else dict(_DARK))
    elif brand_on:
        _bg, _bg2 = _theme_from_rgb(ppt_assets.brand_rgb())  # 色板＝LOGO 品牌色（深色派生）
        pal = dict(_DARK, bg=_bg, bg2=_bg2, card=_bg2)
    elif brand_rgb:
        pal = _brand_palette(brand_rgb, LIGHT) or (dict(_LIGHT) if LIGHT else dict(_DARK))  # 品牌色专属配色（派生失败回默认主题）
    elif picked:
        pal = dict(picked["pal"])  # 命名主题：整套精选 9 键色板（背景/卡片/文字/强调全跟随）
    elif LIGHT:
        pal = dict(_LIGHT)  # 浅色专业主题（品牌手册/企业介绍等）
    else:
        # 由**整套图**取一个代表色（一套一个色系、与背景图同色系，绝不绿底蓝卡）；无图则默认深蓝。
        _deck_rgb = ppt_assets.aggregate_color([cover_bg] + list(_illus_map.values())) if do_images else None
        _bg, _bg2 = _theme_from_rgb(_deck_rgb)
        pal = dict(_DARK, bg=_bg, bg2=_bg2, card=_bg2)
    # 2026-10-22 用户：PPT 格式页签里选了风格 → 中性色以《通用培训课件生成程序》为准
    #   （背景/卡片/描边/文字四类；强调色仍跟 LOGO/品牌色走，与程序同一套做法）。未启用 → 一个字不改。
    from . import pptformat as _pptf_ref
    _ref = _pptf_ref.reference_palette()
    if _ref:
        pal.update(_ref)
    NAVY, NAVY_HI = pal["bg"], pal["bg2"]
    GOLD = pal["accent"]
    TEXT_LIGHT = pal["title"]
    CREAM = pal["body"]
    MUTED = pal["dim"]
    CARD_FILL = pal["card"]
    CARD_BORDER = pal.get("card_border", GOLD)
    ACCENT2 = pal.get("accent2", COPPER)  # 次强调色（图表第二系列等用）
    # 图表第三系列专用中性色：**与文字色解耦**——深底文字一律纯白（用户 2026-07-03），但第 3 系列/饼图第 3 片
    # 若跟着 MUTED 变纯白，饼图上的白色百分比标签会「白字压白片」看不见；故深色主题固定用浅灰 C8C8C8
    # （与旧默认第三系列同观感），浅色主题照旧用该主题 dim 灰。这是装饰用色、不是文字，不违「深底文字纯白」铁律。
    CHART_NEUTRAL = MUTED if LIGHT else "C8C8C8"
    # 封面/章节/结尾这类"压在深色大图上"的页，文字一律用纯白（无论深浅主题）——浅色主题也只让内容页变浅，
    # 大图封面仍是深色照片、纯白才读得清（副标题原为暖白 F3EEE6，2026-07-03 一并改纯白）。
    COVER_TITLE, COVER_SUB = "FFFFFF", "FFFFFF"

    # —— 整套配图「兜底回填」（用户 2026-06-25 明令：每页都要有背景图、绝不留空白底）——
    #    generate_all 已做"章节间复用"，但**封面失败不回填、且封面与章节互不串用**；并且当某节标题在 outline 里
    #    与生图用的键对不上（或该节生图恰好失败）时，illus_for 会拿到 None → 该页落灰底＝"空白背景"。
    #    这里在**整套层**再补一道：只要全套里**有任意一张**成功的图，就让封面 + 每个章节键都能拿到一张图
    #    （封面缺则借第一张、章节缺则轮转借用），从根上保证"没有一页是纯灰底"。
    #    with_images=False（如单元测试/纯文本场景）时池子为空 → 一切照旧走渐变底，零回归。
    _img_pool = [im for im in ([cover_bg] + list(_illus_map.values())) if im]
    if _img_pool:
        if not cover_bg:
            cover_bg = _img_pool[0]
        _seen_keys: list = []
        for _pg in outline["pages"]:
            _k = _pg["title"]  # 逐页键＝该页标题（与 generate_all 的逐页主题对齐·用户 2026-06-26）
            if _k and _k not in _seen_keys:
                _seen_keys.append(_k)
        _ri = 0
        for _k in _seen_keys:
            if not _illus_map.get(_k):
                _illus_map[_k] = _img_pool[_ri % len(_img_pool)]
                _ri += 1

    def illus_for(section_title):
        # 章节配图缺失时回落到封面背景图（已被上面的兜底回填补齐），确保内容页绝不空白。
        return _illus_map.get(section_title or "") or cover_bg

    def short_line_size(text, size, width, limit=1.5):
        # 仅给接近单行的中文短句留出标点宽度。保留显式断行和长段落的原字号。
        if size < 14 or "\n" in text or not re.search("[一-鿿]", text):
            return size
        fit = width / (_EMU_PER_PT * max(1, _disp_len(text)) * 1.015)
        return int(fit * 2) / 2 if size - limit <= fit < size else size

    def add_text(slide, x, y, cx, cy, runs, *, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=8, tight=False, name=None):
        """runs: list of (text, sz, color_hex, bold)。一段一行（首行用首 run 的样式）。
        tight=True：清零文本框默认内边距(~0.1")，用于"窄框里放大号短文本"（如目录大编号），避免被默认留白挤到换行。
        name=打在形状上的「出身记号」（如 'owl:title' / 'owl:takeaway'）：渲染时盖章、回读时认出「这框是标题/小结」，
        让在线编辑能「点哪个文字框就知道改的是页标题还是小结」。默认 None＝不盖章（绝大多数框都无需记号，零影响）。"""
        tb = slide.shapes.add_textbox(Emu(x), Emu(y), Emu(cx), Emu(cy))
        if name:
            try:
                tb.name = name  # 出身盖章：供 pptlayout 回读时还原成 item["src"]，是「点哪改哪」页内编辑的根
            except Exception:
                pass  # 命名失败绝不连累出图（记号只是锦上添花、丢了顶多退回原来的表单编辑）
        tf = tb.text_frame
        tf.word_wrap = True
        tf.vertical_anchor = anchor
        if tight:
            for _m in ("margin_left", "margin_right", "margin_top", "margin_bottom"):
                setattr(tf, _m, Emu(0))
        for i, line in enumerate(runs):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.alignment = align
            p.space_after = Pt(space_after)
            p.line_spacing = 1.25
            # 一行可为：单 run 元组 (text,sz,color,bold[,level])；或多 run——(parts_list, level) / 直接 parts_list。
            # 多 run 用于"鎏金符号/编号 + 暖白正文"这种一行两色（参照用户母版的金色点睛）。
            if isinstance(line, list):
                parts, level = line, 0
            elif isinstance(line[0], (list, tuple)):
                parts, level = line[0], (line[1] if len(line) > 1 else 0)
            else:
                parts, level = [line[:4]], (line[4] if len(line) > 4 else 0)
            if level:
                p.level = level
            for text, sz, color, bold in parts:
                # 行内记号清洗（**粗**/*斜*/`码`/~~删~~/三星号/[文字](链接)→文字（域名））：与 Word/Excel/PDF 同口径。
                # 复用 _md_line 拿"去记号纯文本"（含贴边规则与代码内星号保护），本 run 加粗仍按既有 bold；
                # 这样标题/封面/目录/分节标题/散段等"整段单 run"路径也不再外露记号。干净文本时 _md_line 秒退、无开销。
                clean = "".join(seg[0] for seg in _md_line(text, sz, color, bold))
                clean = _PPT_CTRL.sub("", clean)
                # 接近一行的中文短句，微调字号以免末字落单。显式换行使用 Office 的软回车。
                if not tight and len(parts) == 1:
                    sz = short_line_size(clean, sz, cx - tf.margin_left - tf.margin_right)
                for j, segment in enumerate(clean.replace("\r\n", "\n").replace("\r", "\n").split("\n")):
                    if j:
                        p.add_line_break()
                    r = p.add_run()
                    r.text = segment
                    r.font.size = Pt(sz)
                    r.font.bold = bold
                    r.font.color.rgb = _hex(color)
                    _set_font(r)
        return tb

    def add_bar(slide, x, y, cx, cy, color):
        sp = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(x), Emu(y), Emu(cx), Emu(cy))
        sp.fill.solid()
        sp.fill.fore_color.rgb = _hex(color)
        sp.line.fill.background()
        sp.shadow.inherit = False
        return sp

    # —— 透明度统一口径（用户 2026-06-26 定调，长期铁律）——————————————————————————
    #   背景遮罩：透明度 35%~45%（不透明度 alpha 55~65）；版式/文字等其它填充：透明度 15%~30%（alpha 70~85）。
    #   "背景图颜色越深，透明度越高"：按当前页背景**暗度** d∈[0,1] 在各自带内取值——越暗 alpha 越低（越透）。
    #   浅色主题用**白纱压深字**，那里"越深越透"会让深字看不清→反向取（越深越实），同样落在区间内、好看与看得清两头都顾。
    _MASK_BAND = (55, 65)    # 遮罩：alpha 55(=45%透) ~ 65(=35%透)
    _FILL_BAND = (70, 85)    # 填充：alpha 70(=30%透) ~ 85(=15%透)
    _cur_dark = {"d": 0.45}  # 当前页背景暗度（铺背景时写入；本页所有遮罩/填充据此取不透明度）


    def _mask_alpha(kind="content"):
        """整页背景遮罩不透明度（落在 35%~45% 透明带）：背景越暗越透；封面/章节露图多、内容/目录护可读。"""
        d = _cur_dark["d"]
        kw = {"cover": 1.0, "section": 0.8, "closing": 0.55,
              "toc": 0.2, "content": 0.0}.get(kind, 0.4)
        dd = d if not LIGHT else (1.0 - d)
        return _band_alpha(_MASK_BAND, 0.6 * dd + 0.4 * kw)

    def _panel_alpha(heavy=False):
        """版式/文字等填充不透明度（统一落在 15%~30% 透明带）：背景越暗越透。
        heavy=True 给表格/图表页的"重纱"用——偏实一端、把图压成淡底纹、保高密度数据清晰。"""
        d = _cur_dark["d"]
        dd = d if not LIGHT else (1.0 - d)
        return _band_alpha(_FILL_BAND, (0.3 * dd) if heavy else dd)

    def _shape_fill(shape, color, alpha=None):
        """版式主体色块统一走半透明实色填充：背景图透出来一点、和卡片面板一致——用户定调"版式填充要半透明"。
        给那些定义版式骨架的大色块用（核心圆/节点圆/环带/根框/表头条/箭头段/六边形/梯形…）；小功能标记
        （序号小圆/圆点/箭头/对勾/奖牌/趋势箭头/徽标）和数据图（柱状图/原生图表/表格）仍走实色，保数字与标记锐利。
        透明度统一口径：alpha 省略时按本页背景暗度落在 15%~30% 透明带（越暗越透）。"""
        shape.fill.solid()
        shape.fill.fore_color.rgb = _hex(color)
        _fill_alpha(shape, _panel_alpha() if alpha is None else alpha)
        return shape

    def add_fade(slide, x, y, w, h, stops, angle_deg):
        """渐隐遮罩：一块带透明度渐变的矩形（让背景图"巧妙融合"地隐入文字区，而非硬生生压一层）。
        stops: [(pos0~1, hex, alpha0~100)]；angle_deg: 0=向右、90=向下。用裸 OOXML 拼 gradFill 以精确控每档透明度。"""
        sp = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(x), Emu(y), Emu(w), Emu(h))
        sp.line.fill.background()
        sp.shadow.inherit = False
        spPr = sp._element.spPr
        for tag in ("a:noFill", "a:solidFill", "a:gradFill", "a:blipFill", "a:pattFill", "a:grpFill"):
            e = spPr.find(qn(tag))
            if e is not None:
                spPr.remove(e)
        grad = spPr.makeelement(qn("a:gradFill"), {})
        gsLst = grad.makeelement(qn("a:gsLst"), {})
        for pos, hexc, alpha in stops:
            gs = grad.makeelement(qn("a:gs"), {"pos": str(int(pos * 100000))})
            clr = grad.makeelement(qn("a:srgbClr"), {"val": hexc})
            clr.append(grad.makeelement(qn("a:alpha"), {"val": str(int(alpha * 1000))}))
            gs.append(clr)
            gsLst.append(gs)
        grad.append(gsLst)
        grad.append(grad.makeelement(qn("a:lin"), {"ang": str(int(angle_deg * 60000)), "scaled": "1"}))
        ln = spPr.find(qn("a:ln"))
        (ln.addprevious(grad) if ln is not None else spPr.append(grad))
        return sp

    def place_cover_picture(slide, x, y, w, h, data, *, border=False):
        """把图等比裁切铺满给定矩形（cover），绝不拉伸变形（质检⑤）；可选鎏金细边框。"""
        iw, ih = ppt_assets.img_size(data)
        src_ar, dst_ar = iw / ih, w / h
        pic = slide.shapes.add_picture(io.BytesIO(data), Emu(x), Emu(y), Emu(w), Emu(h))
        if src_ar > dst_ar:  # 源更宽 → 裁左右
            c = (1 - dst_ar / src_ar) / 2
            pic.crop_left = pic.crop_right = c
        elif src_ar < dst_ar:  # 源更高 → 裁上下
            c = (1 - src_ar / dst_ar) / 2
            pic.crop_top = pic.crop_bottom = c
        if border:
            pic.line.color.rgb = _hex(GOLD)
            pic.line.width = Pt(1.25)
        else:
            pic.line.fill.background()
        return pic

    def place_contain_picture(slide, x, y, w, h, data):
        """T128·把图**完整**等比放进给定矩形并居中（contain）——与 place_cover_picture（cover 会裁掉两边/上下）互补。
        背景图可裁（那只是氛围），**用户正文配图一个像素都不能裁**——那是内容，裁了就是丢数据（铁律 0）。
        只缩不放：源图按 96 DPI 的原始尺寸（1 px = 9525 EMU）还小于这个框，就按原尺寸摆在正中、绝不拉大糊掉
        ——与 Word / PDF 里同一张图的呈现口径一致（那两处也是 fit_scale 只缩不放）。"""
        iw, ih = ppt_assets.img_size(data)
        if not iw or not ih:
            return None
        s = min(float(w) / iw, float(h) / ih, 9525.0)   # 9525 EMU/px＝96 DPI 原始尺寸，即"只缩不放"的上限
        dw, dh = max(int(iw * s), 1), max(int(ih * s), 1)
        pic = slide.shapes.add_picture(
            io.BytesIO(data), Emu(int(x + (w - dw) // 2)), Emu(int(y + (h - dh) // 2)), Emu(dw), Emu(dh))
        pic.line.fill.background()
        return pic

    def add_overlay(slide, color, alpha_pct):
        """整页半透明遮罩：压在背景图之上、文字之下，保证文字与背景对比度（质检④）。"""
        sp = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(0), Emu(0), Emu(W), Emu(H))
        sp.fill.solid()
        sp.fill.fore_color.rgb = _hex(color)
        sp.line.fill.background()
        sp.shadow.inherit = False
        _fill_alpha(sp, alpha_pct)
        return sp

    def paint_bg(slide, kind, img):
        """铺背景（用户 2026-06-25 明令：**每页都要有背景图、绝不空白底**）：
        · 有图＝整页贴题大图 + 半透遮罩保文字对比度——深色主题(及结尾页白字)压**深蓝**遮罩；
          浅色主题的封面/目录/章节压**白色薄纱**（深色字读得清、与浅色内容页同口径）。
          遮罩不透明度统一走 _mask_alpha（35%~45% 透明、背景越暗越透；封面/章节露图多、内容/目录护可读）。
        · 没图（极少见：整套一张都没生成成功 / with_images=False）才退渐变底——不交白卷、但这才是"空白"的唯一来源。"""
        if img:
            place_cover_picture(slide, 0, 0, W, H, img)
            _cur_dark["d"] = _img_darkness(img)   # 记下本页背景暗度→本页遮罩/填充据此取不透明度
            # 浅色主题、且**非结尾页**（结尾页是白字"谢谢观看"、要深底）→ 白色薄纱；其余（深色主题任意页 / 浅色结尾）→ 深蓝遮罩。
            if LIGHT and kind != "closing":
                add_overlay(slide, "FFFFFF", _mask_alpha(kind))
            else:
                add_overlay(slide, "0F2B46", _mask_alpha(kind))
            return
        # —— 没有任何配图时的渐变兜底（与改造前逐字节一致，零回归）——
        _cur_dark["d"] = 0.2 if LIGHT else 0.6   # 无图：按主题给中性默认暗度（浅底偏亮、深底偏暗）
        cover_like = kind in ("cover", "closing")
        if LIGHT and not cover_like:
            grad_bg(slide, NAVY, NAVY_HI)  # 浅色内容/目录/章节：干净浅底（bg→bg2 极淡）
        elif LIGHT and kind == "cover":
            grad_bg(slide, NAVY, NAVY_HI)  # 浅色封面：干净浅底（NAVY/NAVY_HI 在浅色主题即浅色）
        elif LIGHT:
            grad_bg(slide, "12243C", "1B3658")  # 浅色结尾页没图 → 深蓝渐变兜底（白字可读）
        else:
            grad_bg(slide, NAVY, NAVY_HI)  # 深色主题：海军蓝渐变

    def add_card_panel(slide, x, y, w, h, *, border=True, alpha=92, shape=None, radius=0.06):
        """内容卡片底：圆角(或直角/胶囊)面板。深色主题＝半透海军蓝 + 鎏金描边（叠在大图上）；
        浅色主题＝**实白卡 + 浅蓝灰描边**（干净专业，参照用户品牌 PPT）。shape/radius/border 变化用于"版式不单调"。"""
        sp = slide.shapes.add_shape(shape or MSO_SHAPE.ROUNDED_RECTANGLE, Emu(x), Emu(y), Emu(w), Emu(h))
        try:
            sp.adjustments[0] = radius
        except Exception:  # noqa: BLE001
            pass
        sp.fill.solid()
        sp.fill.fore_color.rgb = _hex(CARD_FILL)
        # 填充不透明度统一口径（用户 2026-06-26 铁律）：结构/文字卡一律落在 15%~30% 透明带、按本页背景暗度自适应
        # （越暗越透）；调用方传的 alpha 已不再驱动颜色，仅 alpha>=100 的少数退化兜底条仍取实色（随后多被 _shape_fill 覆写为半透）。
        _fill_alpha(sp, 100 if alpha >= 100 else _panel_alpha())
        if border or LIGHT:  # 浅色主题始终给浅描边，让白卡在浅底上有清晰边界
            sp.line.color.rgb = _hex(CARD_BORDER if LIGHT else GOLD)
            sp.line.width = Pt(1.0 if LIGHT else 0.75)
        else:
            sp.line.fill.background()
        sp.shadow.inherit = False
        return sp

    def add_badge(slide, x, y, d, num):
        """鎏金圆形编号徽标（当"图标"点缀，参照母版每条要点带图标）：金底深蓝数字。"""
        c = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(x), Emu(y), Emu(d), Emu(d))
        c.fill.solid()
        c.fill.fore_color.rgb = _hex(GOLD)
        c.line.fill.background()
        c.shadow.inherit = False
        tf = c.text_frame
        tf.word_wrap = False
        tf.vertical_anchor = MSO_ANCHOR.MIDDLE
        for m in ("margin_top", "margin_bottom", "margin_left", "margin_right"):
            setattr(tf, m, Emu(0))
        p = tf.paragraphs[0]
        p.alignment = PP_ALIGN.CENTER
        r = p.add_run()
        r.text = str(num)
        r.font.size = Pt(15)
        r.font.bold = True
        r.font.color.rgb = _hex(NAVY)
        _set_font(r)
        return c

    def add_icon_badge(slide, x, y, d, icon_name, *, filled=False):
        """语义图标徽标（替代数字、参照母版"每条要点配一个贴意思的图标"）：
        默认深蓝圆底 + 鎏金细环 + 鎏金图标；filled=True 金底 + 深蓝图标（强调点）。缺 PIL 自动退回纯描边圈。"""
        c = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(x), Emu(y), Emu(d), Emu(d))
        c.fill.solid()
        if LIGHT:  # 浅色主题：淡蓝圆底 + 专业蓝细环 + 蓝图标（filled 时蓝底白图标）
            c.fill.fore_color.rgb = _hex(GOLD if filled else "EAF1FB")
            if not filled:
                c.line.color.rgb = _hex(GOLD)
                c.line.width = Pt(1.0)
            else:
                c.line.fill.background()
            icon_color = "FFFFFF" if filled else GOLD
        else:  # 深色主题：半透深蓝圆底 + 鎏金细环 + 鎏金图标
            c.fill.fore_color.rgb = _hex(GOLD if filled else NAVY)
            if not filled:
                _fill_alpha(c, _panel_alpha())
                c.line.color.rgb = _hex(GOLD)
                c.line.width = Pt(1.0)
            else:
                c.line.fill.background()
            icon_color = NAVY if filled else GOLD
        c.shadow.inherit = False
        png = ppt_icons.icon_png(icon_name, color=icon_color, size=220) if ppt_icons.available() else None
        if png:
            iw = int(d * 0.56)
            off = (d - iw) // 2
            slide.shapes.add_picture(io.BytesIO(png), Emu(x + off), Emu(y + off), width=Emu(iw), height=Emu(iw))
        return c

    def _icon_of(p, seq):
        # 优先用本页已分配好的图标（assign_icons：强关联 + 同页去重）；兜底按文字挑。
        return p.get("_icon") or ppt_icons.icon_for(p.get("text", ""), seq)

    def render_cards(slide, points, x, y, w, h, start=1, cstyle=0):
        """把要点渲染成卡片，**卡片高度随文字自适应**铺满版心、绝不溢出。cstyle 切换 3 种卡面观感，避免"每页都一个方框"死板：
        0=圆角描边卡+圆形编号；1=无边填充卡+左侧鎏金竖条；2=**轻圆角**填充卡+大号鎏金编号（无描边）。
        ⚠️ cstyle 2 的卡面是**普通轻圆角矩形**——绝不用胶囊/全圆角（用户 2026-06-25 明令：左右边框像椭圆的胶囊排版太难看、禁止出现在 PPT 里）。"""
        n = max(1, len(points))
        gap = CARD_GAP if n > 1 else 0
        body_sz = SZ_BODY
        base = [_card_h(p["text"], w) for p in points]
        total = sum(base) + gap * (n - 1)
        if total > h:
            # 内容高于版心 → **整体等比缩小**（卡高 + 正文字号同步缩、字号保 ≥11pt 可读下限）：
            # 让卡片总高精确收进版心、**绝不让文字/卡片跑出版心**（用户"绝不溢出"硬要求；
            # 兜住"单条超长要点·一张卡就超过整页版心"这类上游拆页拦不住的边界）。
            s = h / total
            base = [max(1, int(b * s)) for b in base]
            gap = int(gap * s)
            body_sz = max(11, int(round(SZ_BODY * s)))
        free = h - sum(base) - gap * (n - 1)
        if free > 0:
            # 富余空间**不再全摊给卡片**（否则内容少时卡片被撑得很高、内部大片空荡）：每张卡按自身内容
            # 只补一段「有上限的呼吸量」（至多再长半身 + 一个卡距），剩下的留作上下边距、整组垂直居中——
            # 内容少时卡片自动收紧 + 居中、不留大片空白（用户 2026-06-25）。内容接近撑满时 free 很小、
            # grow≈free//n 仍几乎铺满，稠密页观感不变、零回归。
            grow = [min(free // n, b // 2 + CARD_GAP) for b in base]
            heights = [b + g for b, g in zip(base, grow)]
            cy = y + max(0, (h - sum(heights) - gap * (n - 1)) // 2)
        else:
            heights = base
            cy = y
        for i, p in enumerate(points):
            ch = heights[i]
            num = start + i
            strong = bool(p.get("strong"))
            color = GOLD if strong else CREAM
            padx = int(w * 0.04)
            # 出身盖章：把这张正文卡认回「源大纲该页第几条要点」（_src·随内容拆页也带绝对序号不错位），供页内直接编辑改回**同一条**。
            #   竖卡把整条要点原文逐字放进一个框，恒可盖；折叠/占位/无 _src 由 _bullet_provenance_name 统一判（同一逻辑只留一处）。
            _bname = _bullet_provenance_name(p)
            if cstyle == 1:  # 无边填充卡 + 左侧**纯鎏金图标**（无圈，区别于 cstyle0 的图标圈）
                add_card_panel(slide, x, cy, w, ch, border=False, alpha=86, radius=0.04)
                isz = min(int(ch * 0.44), 440000)
                png = ppt_icons.icon_png(_icon_of(p, i), color=GOLD, size=220) if ppt_icons.available() else None
                if png:
                    slide.shapes.add_picture(io.BytesIO(png), Emu(x + padx), Emu(cy + (ch - isz) // 2), width=Emu(isz), height=Emu(isz))
                    tx = x + padx + isz + int(w * 0.04)
                else:
                    tx = x + padx
                add_text(slide, tx, cy, x + w - tx - padx, ch, [_md_line(p["text"], body_sz, color, strong)], anchor=MSO_ANCHOR.MIDDLE, space_after=0, name=_bname)
            elif cstyle == 2:  # 轻圆角填充卡 + 大号鎏金编号（保留一种"数字"观感、与图标款错开，增加变化）
                # radius 用与默认卡一致的 0.06 轻圆角——**绝不再用 0.5 胶囊**（用户 2026-06-25：左右像椭圆的胶囊太难看、禁用）。
                add_card_panel(slide, x, cy, w, ch, border=False, alpha=84, shape=MSO_SHAPE.ROUNDED_RECTANGLE, radius=0.06)
                nw = int(w * 0.13)
                add_text(slide, x + int(w * 0.05), cy, nw, ch, [(f"{num:02d}", max(14, 30 * body_sz // SZ_BODY), GOLD, True)], anchor=MSO_ANCHOR.MIDDLE)
                tx = x + int(w * 0.05) + nw + int(w * 0.02)
                add_text(slide, tx, cy, x + w - tx - int(w * 0.06), ch, [_md_line(p["text"], body_sz, color, strong)], anchor=MSO_ANCHOR.MIDDLE, name=_bname)
            else:  # cstyle 0：圆角描边卡 + **图标圈徽标**（贴意思的语义图标）
                add_card_panel(slide, x, cy, w, ch, border=True, alpha=90)
                d = min(int(ch * 0.46), 520000)
                add_icon_badge(slide, x + padx, cy + (ch - d) // 2, d, _icon_of(p, i), filled=strong)
                tx = x + padx + d + int(w * 0.03)
                add_text(slide, tx, cy, x + w - tx - padx, ch, [_md_line(p["text"], body_sz, color, strong)], anchor=MSO_ANCHOR.MIDDLE, space_after=0, name=_bname)
            cy += ch + gap

    def render_toc(slide, names, x, y, w, h):
        """目录**永远一页**：条目少(≤8)单列、多则双列，行高按条数等分自适应铺满，绝不分页、绝不溢出（用户要求）。
        目录条目都是短标题(单行)，等分行高即便很多条也容得下。
        ★ 章节多了总结压缩（用户 2026-07-30 真机：65 章节塞 3 列、字小看不清+溢出框外）：**≤ 20 章节**全列（现状，
        单列/双列/3 列）；**> 20 章节**按页码范围分组（比如 65 章节分 4 组，每组 ~16 页），**组标题用该组第一页的
        标题**——不拆多页、总结压缩成一页、目录条目从"每章节一条"变"每组一条"（用户一眼看清大结构、不再密密麻麻）。"""
        import math

        names = [_strip_section_num(s) for s in names]  # 去掉模型自编的序号，避免与目录鎏金编号徽标重号
        n = max(1, len(names))
        # ★ 章节多了总结压缩（用户 2026-07-30）：> 20 章节按页码范围分组（组标题用该组第一页的标题 + 页码范围）
        if n > 20:
            # 每组 ~16 页（4 组封顶：65 章节分 4 组、每组 ~16 页；> 64 章节也 4 组、每组页数更多）
            groups = min(4, math.ceil(n / 16))
            per_group = math.ceil(n / groups)
            grouped = []
            for gi in range(groups):
                start_idx = gi * per_group
                end_idx = min((gi + 1) * per_group, n)
                if start_idx >= n:
                    break
                # 组标题 = 该组第一页的标题 + 页码范围（比如"战略定位（1-16）"）
                first_title = names[start_idx]
                grouped.append(f"{first_title}（{start_idx + 1}-{end_idx}）")
            names = grouped
            n = len(names)
        # 条目越多列越多（封顶 3 列，再多中文标题就太窄了）；行高等分铺满、整体居中。
        cols = 1 if n <= 6 else (2 if n <= 14 else 3)
        rows = math.ceil(n / cols)
        gxx = int(w * 0.03) if cols > 1 else 0
        gyy = min(CARD_GAP, max(40000, (h // rows) // 6))
        col_w = (w - gxx * (cols - 1)) // cols
        row_h = min((h - gyy * (rows - 1)) // rows, 820000)
        used_h = row_h * rows + gyy * (rows - 1)
        oy = y + max(0, (h - used_h) // 2)
        padx = int(col_w * 0.038)
        # 编号改用**大号清晰数字**（参照标杆"01 02"风格、零补两位、鎏金/主题色加粗）：字号随行高定、平排——
        # 绝不再把两位数硬塞进十几磅的小圆圈里糊成一团（用户 2026-06-11"目录编号都看不清"的真因）。
        num_sz = max(13, min(24, int(row_h / _EMU_PER_PT * 0.54)))
        num_w = int(num_sz * _EMU_PER_PT * 1.45)  # 两位数横向宽度（tight 清零内边距，两位数一行放下不换行）
        tx0 = padx + num_w + int(col_w * 0.028)
        # 标题字号自适应：取一档能让**最长条目**在本列文字宽度内一行放下的字号（封顶 SZ_BODY、保底 12），全表统一。
        text_w_pt = max(40.0, (col_w - tx0 - padx) / _EMU_PER_PT)
        longest = max((_disp_len(s) for s in names), default=1) or 1
        toc_sz = max(12, min(SZ_BODY, int(text_w_pt / longest * 0.92)))
        for i, name in enumerate(names):
            col, row = i // rows, i % rows  # 列优先：编号自然顺读
            cx = x + col * (col_w + gxx)
            cy = oy + row * (row_h + gyy)
            add_card_panel(slide, cx, cy, col_w, row_h)
            add_text(
                slide, cx + padx, cy, num_w, row_h,
                [(f"{i + 1:02d}", num_sz, GOLD, True)],
                anchor=MSO_ANCHOR.MIDDLE, space_after=0, tight=True,
            )
            add_text(
                slide, cx + tx0, cy, col_w - tx0 - padx, row_h,
                [(name, toc_sz, CREAM, False)], anchor=MSO_ANCHOR.MIDDLE, space_after=0,
            )

    def render_cards_row(slide, points, x, y, w, h, start=1, cstyle=0):
        """要点横排成一排卡片（徽标在上、正文居中），适合 3 条并列——与竖排卡片错开、增加版式变化。"""
        n = max(1, len(points))
        gap = int(w * 0.03)
        cw = (w - gap * (n - 1)) // n
        # —— 内容稀疏时收紧卡片高度并垂直居中（用户 2026-06-25：不留大片空白）：估最高一张卡的内容高
        #    （徽标 + 正文行高）再加固定留白，把整条版心收成居中带；内容多时原样返回、稠密页零回归。
        # 卡片已留边，文本框不再重复缩进。相邻短句共用同一字号，保留可编辑原文。
        inset = int(cw * 0.05)
        text_w = cw - 2 * inset
        body_sz = min((short_line_size(p["text"], SZ_BODY, text_w, 2) for p in points), default=SZ_BODY)
        d = min(int(cw * 0.26), 520000)
        rows = max((_lines_at(p["text"], body_sz, text_w) for p in points), default=1)
        need = d + rows * int(body_sz * 1.5 * _EMU_PER_PT)
        y, h = _center_band(y, h, need + int(h * 0.26), min_frac=0.5)
        for i, p in enumerate(points):
            cx = x + i * (cw + gap)
            add_card_panel(slide, cx, y, cw, h, border=(cstyle != 1), alpha=88, radius=0.08)
            strong0 = bool(p.get("strong"))
            hy = y + int(h * 0.09)  # 卡面"头部"起始 y
            # 卡面随 cstyle 轮换（图标圈/纯金图标/大号编号）——让连着出现的横排页观感不同、避免单调。
            if cstyle == 2:  # 大号鎏金编号
                add_text(slide, cx, hy, cw, d, [(f"{start + i:02d}", 30, GOLD, True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            elif cstyle == 1 and ppt_icons.available():  # 纯鎏金图标（无圈）
                _png = ppt_icons.icon_png(_icon_of(p, start - 1 + i), color=GOLD, size=220)
                if _png:
                    slide.shapes.add_picture(io.BytesIO(_png), Emu(cx + (cw - d) // 2), Emu(hy), width=Emu(d), height=Emu(d))
            else:  # cstyle 0：图标圈徽标
                add_icon_badge(slide, cx + (cw - d) // 2, hy, d, _icon_of(p, start - 1 + i), filled=strong0)
            ty = hy + d + int(h * 0.05)
            strong = bool(p.get("strong"))
            add_text(
                slide, cx + inset, ty, text_w, y + h - ty - int(h * 0.06),
                [_md_line(p["text"], body_sz, (GOLD if strong else CREAM), strong)],
                align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=4, tight=True,
                name=_bullet_provenance_name(p),  # 横排卡整条原文一个框 → 盖出身供页内直改（同一逻辑只留一处）
            )

    def _fit_sz(text, w_emu, h_emu, sz0=SZ_BODY, min_sz=11, lh=1.32):
        """在给定文本框宽/高内，取能让文本换行后竖直放得下的最大字号（sz0→min_sz）——四种新卡片版式共用，
        保"文字绝不溢出卡片"（用户红线）。窄框传 min_cpl=2.0 取真实行数，绝不谎报"一行装得下"。"""
        sz = int(sz0)
        while sz > min_sz:
            ln = _lines_at(text or "", sz, max(1, int(w_emu)), min_cpl=2.0)
            if ln * sz * lh * _EMU_PER_PT <= h_emu:
                break
            sz -= 1
        return max(min_sz, sz)

    def render_numbers(slide, points, x, y, w, h, start=1):
        """编号要点：大号鎏金两位数序号（01 02 03…）领衔的编号卡阵——专给"逐条编号/依次列举"的**有序**要点，
        一眼看清条目次序（与竖卡/宫格/横排错开、增加变化）。1/2/3 列随条数自适应，字号随卡高自适应、绝不溢出。"""
        import math

        n = max(1, len(points))
        cols = 1 if n == 1 else (2 if n <= 4 else 3)
        rows = math.ceil(n / cols)
        gx = int(w * 0.03) if cols > 1 else 0
        gy = int(h * 0.045) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        for i, p in enumerate(points):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90)
            strong = bool(p.get("strong"))
            padx = int(cw * 0.06)
            nsz = max(22, min(48, int(ch / _EMU_PER_PT * 0.40)))     # 大号序号字随卡高自适应
            nw = int(nsz * _EMU_PER_PT * 1.7)                        # 两位数横宽（tight 清内边距、一行放下）
            add_text(slide, cx + padx, cy, nw, ch, [(f"{start + i:02d}", nsz, GOLD, True)],
                     anchor=MSO_ANCHOR.MIDDLE, space_after=0, tight=True)
            bx = cx + padx + nw + int(cw * 0.015)                    # 鎏金分隔竖条
            add_bar(slide, bx, cy + int(ch * 0.22), max(18000, int(cw * 0.006)), int(ch * 0.56), GOLD)
            tx = bx + int(cw * 0.035)
            tw = cx + cw - tx - padx
            head, body = _label_split(p.get("text", ""))
            if head and body:  # 拆成"标签＋说明"两行 → 回读拼不回原文，不盖出身（仍走右侧表单编辑）
                hsz = _fit_sz(head, tw, int(ch * 0.5), sz0=SZ_BODY + 1, min_sz=12)
                bsz = _fit_sz(body, tw, int(ch * 0.5), sz0=SZ_BODY - 1, min_sz=11)
                lines = [_md_line(head, hsz, (GOLD if strong else TEXT_LIGHT), True),
                         _md_line(body, bsz, MUTED, False)]
                _nm = None
            else:  # 无冒号 → 整条原文一个框，盖出身供页内直改（同一逻辑只留一处）
                one = p.get("text", "")
                osz = _fit_sz(one, tw, ch, sz0=SZ_BODY, min_sz=11)
                lines = [_md_line(one, osz, (GOLD if strong else CREAM), strong)]
                _nm = _bullet_provenance_name(p)
            add_text(slide, tx, cy, tw, ch, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=4, name=_nm)

    def render_pillars(slide, points, x, y, w, h, start=1):
        """支柱要点：2~4 根等宽立柱，每根顶部一顶**实色鎏金帽**托标题，柱身放语义图标 + 说明——讲"几大支柱/
        四梁八柱"的并列支撑关系（比横排卡更有"柱"的骨架感）。柱高铺满版心，标题/正文自适应缩放绝不溢出。"""
        n = max(1, min(4, len(points)))
        pts = points[:n]
        gap = int(w * 0.045)
        cw = (w - gap * (n - 1)) // n
        cap_h = max(int(h * 0.15), min(int(h * 0.20), 900000))
        for i, p in enumerate(pts):
            cx = x + i * (cw + gap)
            add_card_panel(slide, cx, y, cw, h, border=True, alpha=90)
            strong = bool(p.get("strong"))
            head, body = _label_split(p.get("text", ""))
            cap = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx), Emu(y), Emu(cw), Emu(cap_h))
            try:
                cap.adjustments[0] = 0.14
            except Exception:  # noqa: BLE001
                pass
            cap.fill.solid()
            cap.fill.fore_color.rgb = _hex(GOLD)
            cap.line.fill.background()
            cap.shadow.inherit = False
            cap_title = head or p.get("text", "")
            csz = _fit_sz(cap_title, cw - int(cw * 0.12), cap_h, sz0=SZ_BODY + 1, min_sz=11)
            # 帽标题装整条要点原文（无冒号时 cap_title＝整条）才盖出身供页内直改；「标签：说明」时 cap_title＝标签(半截)，
            # _verbatim_name 比对不上自动落空、绝不误盖（改回哪条含糊 → 仍走右侧表单编辑）。
            add_text(slide, cx + int(cw * 0.06), y, cw - int(cw * 0.12), cap_h,
                     [(cap_title, csz, _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=0,
                     name=_verbatim_name(p, cap_title))
            d = min(int(cw * 0.34), 720000)
            iy = y + cap_h + int(h * 0.05)
            add_icon_badge(slide, cx + (cw - d) // 2, iy, d, _icon_of(p, start - 1 + i), filled=strong)
            btext = body if head else ""
            if btext:
                ty = iy + d + int(h * 0.04)
                tw = cw - int(cw * 0.14)
                th = y + h - ty - int(h * 0.05)
                bsz = _fit_sz(btext, tw, th, sz0=SZ_BODY, min_sz=11)
                add_text(slide, cx + int(cw * 0.07), ty, tw, th,
                         [_md_line(btext, bsz, CREAM, False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=4)

    def render_spotlight(slide, points, x, y, w, h, start=1):
        """主次聚焦：左侧一张"主角"大卡（大图标 + 大标题 + 说明）领衔，右侧若干"配角"小卡竖排——
        专给"一主多次/重中之重"这类**主次分明**的要点（第一条＝主角、放大突出，其余＝配角、并列在侧）。"""
        n = max(1, len(points))
        hero = points[0] if points else {"text": ""}
        rest = points[1:5]  # 最多 4 张配角
        hero_w = int(w * 0.42)
        gap = int(w * 0.035)
        add_card_panel(slide, x, y, hero_w, h, border=True, alpha=94)
        d = min(int(hero_w * 0.30), 900000)
        hx = x + int(hero_w * 0.09)
        hy = y + int(h * 0.10)
        add_icon_badge(slide, hx, hy, d, _icon_of(hero, start - 1), filled=True)
        head, body = _label_split(hero.get("text", ""))
        htitle = head or hero.get("text", "")
        ty = hy + d + int(h * 0.05)
        tw = hero_w - int(hero_w * 0.18)
        hsz = _fit_sz(htitle, tw, int(h * 0.22), sz0=SZ_BODY + 8, min_sz=14)
        # 主角大标题装整条原文（无冒号时 htitle＝整条）才盖出身供页内直改；有冒号时 htitle＝标签(半截)自动落空。
        add_text(slide, hx, ty, tw, int(h * 0.24), [(htitle, hsz, GOLD, True)],
                 anchor=MSO_ANCHOR.TOP, space_after=4, name=_verbatim_name(hero, htitle))
        if head and body:
            by2 = ty + int(h * 0.26)
            bh2 = y + h - by2 - int(h * 0.06)
            bsz = _fit_sz(body, tw, bh2, sz0=SZ_BODY, min_sz=11)
            add_text(slide, hx, by2, tw, bh2, [_md_line(body, bsz, CREAM, False)],
                     anchor=MSO_ANCHOR.TOP, space_after=4)
        rx = x + hero_w + gap
        rw = x + w - rx
        m = max(1, len(rest))
        rgap = int(h * 0.04)
        rh = (h - rgap * (m - 1)) // m
        for i, p in enumerate(rest):
            cy = y + i * (rh + rgap)
            add_card_panel(slide, rx, cy, rw, rh, border=True, alpha=88)
            strong = bool(p.get("strong"))
            dd = min(int(rh * 0.52), 460000)
            add_icon_badge(slide, rx + int(rw * 0.03), cy + (rh - dd) // 2, dd, _icon_of(p, start + i), filled=strong)
            tx = rx + int(rw * 0.03) + dd + int(rw * 0.03)
            tw2 = rx + rw - tx - int(rw * 0.03)
            head2, body2 = _label_split(p.get("text", ""))
            if head2 and body2:  # 拆「标签＋说明」两行 → 回读拼不回原文、不盖出身（仍走右侧表单编辑）
                hsz2 = _fit_sz(head2, tw2, int(rh * 0.52), sz0=SZ_BODY, min_sz=11)
                bsz2 = _fit_sz(body2, tw2, int(rh * 0.52), sz0=SZ_BODY - 4, min_sz=10)
                lines = [_md_line(head2, hsz2, TEXT_LIGHT, True), _md_line(body2, bsz2, MUTED, False)]
                rest_nm = None
            else:  # 无冒号 → 整条原文一个框，盖出身供页内直改（同一逻辑只留一处）
                one = p.get("text", "")
                osz = _fit_sz(one, tw2, rh, sz0=SZ_BODY, min_sz=11)
                lines = [_md_line(one, osz, CREAM, strong)]
                rest_nm = _verbatim_name(p, one)
            add_text(slide, tx, cy, tw2, rh, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=2, name=rest_nm)

    def render_iconrows(slide, points, x, y, w, h, start=1):
        """图标特性：整行"方形图标牌 + 标题 + 说明"的特性清单——专给"功能特性/产品特性/N 大特性"这类并列
        特性罗列（比宫格更宽、每行一条读得顺）。最多 6 行，行少时整体居中，行高与字号自适应绝不溢出。"""
        n = max(1, min(6, len(points)))
        pts = points[:n]
        gap = int(h * 0.035)
        rh = min((h - gap * (n - 1)) // n, int(h * 0.24))
        used = rh * n + gap * (n - 1)
        oy = y + max(0, (h - used) // 2)                         # 行少时整体居中，不头重脚轻
        for i, p in enumerate(pts):
            cy = oy + i * (rh + gap)
            add_card_panel(slide, x, cy, w, rh, border=True, alpha=90)
            strong = bool(p.get("strong"))
            sq = min(int(rh * 0.66), 620000)                    # 方形图标牌（圆角方块）
            sx = x + int(w * 0.02)
            sy = cy + (rh - sq) // 2
            tile = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(sx), Emu(sy), Emu(sq), Emu(sq))
            try:
                tile.adjustments[0] = 0.24
            except Exception:  # noqa: BLE001
                pass
            if LIGHT:
                tile.fill.solid()
                tile.fill.fore_color.rgb = _hex("EAF1FB")
            else:
                _shape_fill(tile, NAVY)
            tile.line.color.rgb = _hex(GOLD)
            tile.line.width = Pt(1.0)
            tile.shadow.inherit = False
            png = ppt_icons.icon_png(_icon_of(p, start - 1 + i), color=GOLD, size=220) if ppt_icons.available() else None
            if png:
                iw = int(sq * 0.56)
                off = (sq - iw) // 2
                slide.shapes.add_picture(io.BytesIO(png), Emu(sx + off), Emu(sy + off), width=Emu(iw), height=Emu(iw))
            tx = sx + sq + int(w * 0.025)
            tw = x + w - tx - int(w * 0.03)
            head, body = _label_split(p.get("text", ""))
            if head and body:  # 拆成"标签＋说明"两行 → 回读拼不回原文，不盖出身（仍走右侧表单编辑）
                hsz = _fit_sz(head, tw, int(rh * 0.5), sz0=SZ_BODY + 1, min_sz=12)
                bsz = _fit_sz(body, tw, int(rh * 0.5), sz0=SZ_BODY - 1, min_sz=11)
                add_text(slide, tx, cy, tw, rh,
                         [_md_line(head, hsz, (GOLD if strong else TEXT_LIGHT), True),
                          _md_line(body, bsz, MUTED, False)],
                         anchor=MSO_ANCHOR.MIDDLE, space_after=3)
            else:  # 无冒号 → 整条原文一个框，盖出身供页内直改（同一逻辑只留一处）
                one = p.get("text", "")
                osz = _fit_sz(one, tw, rh, sz0=SZ_BODY, min_sz=11)
                add_text(slide, tx, cy, tw, rh, [_md_line(one, osz, CREAM, strong)],
                         anchor=MSO_ANCHOR.MIDDLE, space_after=0, name=_bullet_provenance_name(p))

    def render_timeline(slide, points, x, y, w, h):
        """竖向时间线/步骤页：左侧一条鎏金竖线串起**编号圆点**，每步文字在右——专给"流程/步骤/阶段"
        类内容体现先后顺序（与并列的竖卡/宫格错开，凑版式多样）。步文过长自动缩字号、绝不溢出。"""
        n = max(1, len(points))
        rowh = h // n
        cxx = x + int(w * 0.05)                 # 编号圆点中心 x
        d = min(int(rowh * 0.40), 520000)       # 圆点直径
        top = y + rowh // 2
        bot = y + (n - 1) * rowh + rowh // 2
        if n > 1:                               # 串起各点的竖线（圆点画在其上、盖住线段）
            add_bar(slide, cxx - 13000, top, 26000, bot - top, GOLD)
        tx = cxx + d // 2 + int(w * 0.03)       # 文字左缘（圆点右侧）
        tw = x + w - tx - int(w * 0.02)
        for i, p in enumerate(points):
            cy = y + i * rowh
            ccy = cy + rowh // 2
            oval = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cxx - d // 2), Emu(ccy - d // 2), Emu(d), Emu(d))
            oval.fill.solid()
            oval.fill.fore_color.rgb = _hex(NAVY_HI)
            oval.line.color.rgb = _hex(GOLD)
            oval.line.width = Pt(1.6)
            oval.shadow.inherit = False
            add_text(slide, cxx - d // 2, ccy - d // 2, d, d, [(f"{i + 1}", 20, GOLD, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            strong = bool(p.get("strong"))
            # 去掉开头的序号（第一步/①/1.…）——圆点已显示步号，避免"1 + 第一步"重复。
            _t = re.sub(r"^\s*(?:第[一二三四五六七八九十百零0-9]+\s*(?:阶段|步|节|期|批|章|轮|波)|[0-9]+\s*[\.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|step\s*[0-9]+)\s*[：:．。、]?\s*", "", p["text"], flags=re.I).strip() or p["text"]
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(_t, fsz, tw) * int(fsz * 1.35 * _EMU_PER_PT) > rowh - 120000:
                fsz -= 1
            add_text(slide, tx, cy, tw, rowh, [(_t, fsz, (GOLD if strong else CREAM), strong)],
                     anchor=MSO_ANCHOR.MIDDLE, space_after=0)

    def render_timeline_h(slide, points, x, y, w, h):
        """横向阶梯时间线：编号圆点横向一字排开、鎏金横线串起，步文在各自圆点下方居中——
        给"步骤少(≤4)且每步短"的流程用，铺满宽屏、和竖向时间线轮换避免单调。步文过长自动缩字号、绝不溢出。"""
        n = max(1, len(points))
        lane = w // n
        d = min(int(lane * 0.30), int(h * 0.22), 520000)   # 圆点直径
        cy = y + int(h * 0.34)                              # 圆点中心 y（整条带在版心偏中、上下留白更匀）
        cxs = [x + lane * i + lane // 2 for i in range(n)]  # 各圆点中心 x
        if n > 1:                                           # 横线串起各圆点中心（圆点画在其上、盖住线段）
            add_bar(slide, cxs[0], cy - 13000, cxs[-1] - cxs[0], 26000, GOLD)
        ty = cy + d // 2 + int(h * 0.10)                    # 步文起始 y
        th = y + h - ty - int(h * 0.04)
        for i, p in enumerate(points):
            ccx = cxs[i]
            oval = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ccx - d // 2), Emu(cy - d // 2), Emu(d), Emu(d))
            oval.fill.solid()
            oval.fill.fore_color.rgb = _hex(NAVY_HI)
            oval.line.color.rgb = _hex(GOLD)
            oval.line.width = Pt(1.6)
            oval.shadow.inherit = False
            add_text(slide, ccx - d // 2, cy - d // 2, d, d, [(f"{i + 1}", 20, GOLD, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            strong = bool(p.get("strong"))
            # 去掉开头序号（第一步/①/1.…）——圆点已显示步号，避免"1 + 第一步"重复（与竖向时间线同一套清洗）。
            _t = re.sub(r"^\s*(?:第[一二三四五六七八九十百零0-9]+\s*(?:阶段|步|节|期|批|章|轮|波)|[0-9]+\s*[\.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|step\s*[0-9]+)\s*[：:．。、]?\s*", "", p["text"], flags=re.I).strip() or p["text"]
            tw = lane - int(lane * 0.12)
            tx = ccx - tw // 2
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(_t, fsz, tw) * int(fsz * 1.4 * _EMU_PER_PT) > th:
                fsz -= 1
            add_text(slide, tx, ty, tw, th, [(_t, fsz, (GOLD if strong else CREAM), strong)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=0)

    def render_quote(slide, text, x, y, w, h):
        """引用/金句页（观点聚焦）：大号鎏金引号 + 居中大字引文 + 底部短金线——给"结语/寄语/金句/观点"
        类单句内容，安静、有力、留白足。引文过长自动缩字号、绝不溢出。"""
        t = (text or "").strip().strip("「」『』“”\"'【】")
        t = re.sub(r"[\s。．，,；;、]+$", "", t) or t  # 居中大字金句不带句末顿号/逗号/句号，更像标语、也免末尾标点孤立换行
        add_text(slide, x + int(w * 0.05), y - int(h * 0.02), int(w * 0.30), int(h * 0.34),
                 [("“", 110, GOLD, True)], anchor=MSO_ANCHOR.TOP, tight=True)  # 顶部大引号
        tw = int(w * 0.78)
        tx = x + (w - tw) // 2
        ty, th = y + int(h * 0.20), int(h * 0.52)
        fsz = 32
        while fsz > 16 and _lines_at(t, fsz, tw) * int(fsz * 1.5 * _EMU_PER_PT) > th:
            fsz -= 1
        add_text(slide, tx, ty, tw, th, [(t, fsz, CREAM, True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=0)
        add_bar(slide, x + (w - 760000) // 2, y + int(h * 0.82), 760000, 9000, GOLD)  # 底部居中短金线

    def render_twocol(slide, points, x, y, w, h):
        """对比/并列双栏：两个等宽面板并排，各放一项（"标签：说明"自动拆成鎏金小标题 + 正文）——
        给"对比/对照/两种/二者"类内容做并排对照（与竖排/横排错开）。正文过长自动缩字号、绝不溢出。"""
        n = max(2, len(points))
        gap = int(w * 0.055)
        cw = (w - gap * (n - 1)) // n
        # —— 内容稀疏时收紧面板高度并垂直居中（用户 2026-06-25：不留大片空白）：先估最高一栏的自然内容高，
        #    据此把整条版心收成「内容 + 留白」的居中带；内容多时 _center_band 原样返回、稠密页零回归。
        _innerw0 = cw - int(cw * 0.16)
        _d0 = min(int(cw * 0.20), 440000)
        _need = 0
        for _p in points:
            _hd, _bd = _label_split(_p.get("text", ""))
            _lh = int(h * 0.14) if _hd else 0
            _bh = _lines_at(_bd, SZ_BODY, _innerw0) * int(SZ_BODY * 1.5 * _EMU_PER_PT)
            _need = max(_need, _d0 + int(h * 0.05) + _lh + _bh)
        y, h = _center_band(y, h, _need + int(h * 0.16), min_frac=0.52)
        d = min(int(cw * 0.20), 440000)
        gap1 = int(h * 0.05)
        for i, p in enumerate(points):
            cx = x + i * (cw + gap)
            add_card_panel(slide, cx, y, cw, h, border=True, alpha=90, radius=0.05)
            head, body = _label_split(p.get("text", ""))
            innerx, innerw = cx + int(cw * 0.08), cw - int(cw * 0.16)
            label_h = int(h * 0.14) if head else 0
            # 正文自适应缩字号：按"图标+小标题之下到面板底"的可用高度算，保证装得下、绝不溢出（口径同原版）
            avail = (y + h - int(h * 0.06)) - (y + int(h * 0.09) + d + gap1 + label_h)
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(body, fsz, innerw) * int(fsz * 1.5 * _EMU_PER_PT) > avail:
                fsz -= 1
            body_h = _lines_at(body, fsz, innerw) * int(fsz * 1.4 * _EMU_PER_PT)
            # 整组(图标 + 鎏金小标题 + 正文)在面板内**垂直居中**：短内容不再吊在面板上半、下半大片空荡（与宫格/聚焦同一治法）
            y0 = y + max(int(h * 0.07), (h - (d + gap1 + label_h + body_h)) // 2)
            add_icon_badge(slide, cx + (cw - d) // 2, y0, d, _icon_of(p, i), filled=bool(p.get("strong")))
            ty = y0 + d + gap1
            if head:
                add_text(slide, innerx, ty, innerw, int(h * 0.13),
                         [(head, 22, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=2)
                ty += label_h
            # 无冒号时 body＝整条原文，盖出身供页内直改；「标签：说明」时 body＝说明(半截)自动落空（标签另框、改回含糊）。
            add_text(slide, innerx, ty, innerw, body_h + int(h * 0.05), [(body, fsz, CREAM, False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, name=_verbatim_name(p, body))

    def render_quadrant(slide, points, x, y, w, h):
        """象限四宫格 / 2×2 矩阵：四项分置四角、中央一道鎏金十字轴分隔——给"SWOT/四象限/矩阵/四大维度"类内容
        做矩阵化呈现（比平铺宫格更有"矩阵"语义、更专业）。每项"标签：说明"拆成鎏金小标题 + 正文，过长自动缩字号、绝不溢出。"""
        gx = int(w * 0.045)
        gy = int(h * 0.075)
        cw = (w - gx) // 2
        chh = (h - gy) // 2
        cxs = (x, x + cw + gx)
        cys = (y, y + chh + gy)
        add_bar(slide, x + w // 2 - 9000, y, 18000, h, GOLD)     # 中央竖轴（落在两列之间的缝里）
        add_bar(slide, x, y + h // 2 - 9000, w, 18000, GOLD)     # 中央横轴（落在两行之间的缝里）
        d = min(int(cw * 0.13), 420000)
        gap1 = int(chh * 0.06)
        for i, p in enumerate(points[:4]):
            r, c = divmod(i, 2)
            cx, cy = cxs[c], cys[r]
            add_card_panel(slide, cx, cy, cw, chh, border=True, alpha=92, radius=0.05)
            head, body = _label_split(p.get("text", ""))
            innerx, innerw = cx + int(cw * 0.07), cw - int(cw * 0.14)
            label_h = int(chh * 0.24) if head else 0
            avail = (cy + chh - int(chh * 0.08)) - (cy + int(chh * 0.10) + d + gap1 + label_h)
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(body, fsz, innerw) * int(fsz * 1.4 * _EMU_PER_PT) > avail:
                fsz -= 1
            body_h = _lines_at(body, fsz, innerw) * int(fsz * 1.35 * _EMU_PER_PT)
            y0 = cy + max(int(chh * 0.09), (chh - (d + gap1 + label_h + body_h)) // 2)
            add_icon_badge(slide, cx + (cw - d) // 2, y0, d, _icon_of(p, i), filled=bool(p.get("strong")))
            ty = y0 + d + gap1
            if head:
                add_text(slide, innerx, ty, innerw, int(chh * 0.22),
                         [(head, 18, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=2)
                ty += label_h
            # 无冒号时 body＝整条原文，盖出身供页内直改；有冒号时 body＝说明(半截)自动落空（标签另框、改回含糊）。
            add_text(slide, innerx, ty, innerw, body_h + int(chh * 0.06), [(body, fsz, CREAM, False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, name=_verbatim_name(p, body))

    def render_staircase(slide, points, x, y, w, h):
        """阶梯进阶页：相邻台阶从左下往右上**逐级抬升、连成一段上升楼梯**，每级一张鎏金描边块(大号编号 + 短标签)——
        给"进阶/升级/成长/三级跳"类内容体现"步步登高"（与横/纵时间线的线性错开）。标签过长自动缩字号、绝不溢出。"""
        n = max(2, len(points))
        cw = w // n
        base = y + h
        min_h = int(h * 0.36)
        span = int(h * 0.56)
        for i, p in enumerate(points[:6]):
            cx = x + i * cw
            step_h = (min_h + (span * i) // (n - 1)) if n > 1 else (min_h + span // 2)
            top = base - step_h
            pad = int(cw * 0.04)
            add_card_panel(slide, cx + pad, top, cw - 2 * pad, step_h, border=True, alpha=90, radius=0.05)
            add_text(slide, cx, top + int(h * 0.025), cw, int(h * 0.11),
                     [(f"{i + 1:02d}", 24, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            strong = bool(p.get("strong"))
            head, body = _label_split(p.get("text", ""))
            label = (head + "：" + body) if (head and body) else (head or body)
            tw = cw - 2 * pad - int(cw * 0.04)
            fsz = SZ_BODY
            while fsz > 11 and _lines_at(label, fsz, tw) * int(fsz * 1.3 * _EMU_PER_PT) > step_h - int(h * 0.17):
                fsz -= 1
            # 台阶标签整框装 label（无冒号＝整条原文；「标签：说明」按原样重拼）——与要点原文一字不差才盖出身供页内直改。
            add_text(slide, cx + pad + int(cw * 0.02), top + int(h * 0.135), tw, step_h - int(h * 0.16),
                     [(label, fsz, (GOLD if strong else CREAM), strong)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP,
                     name=_verbatim_name(p, label))

    def render_hub(slide, center_label, points, x, y, w, h):
        """中心辐射图（hub-and-spoke / 中枢—辐射）：正中一个强调色实心「核心圆」，外围 3~6 个卡片圆
        沿椭圆环均匀分布、各用一条强调色细线连回核心——给"以X为中心 / 枢纽 / 中枢 / 辐射 / 生态圈 /
        一核多元 / 众星拱月"类内容做"核心+周边"拓扑呈现（与时间线的线性、漏斗的收敛、象限的并置都错开，
        凑版式多样、更专业）。核心标签由 `_hub_center_label(标题)` 萃取。
        细连线先画、被节点与核心圆盖住两端＝看着像边到边相连；连线接口异常优雅退化为只画节点、绝不崩。
        外圈短标签（"标签：说明"取标签、否则取要点文字）过长自动缩字号、装进圆内绝不溢出。"""
        import math
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        cx, cy = x + w // 2, y + h // 2
        cd = min(int(h * 0.34), int(w * 0.21), 1550000)               # 核心圆直径（略大、压住）
        sd = min(int(h * (0.27 - 0.012 * n)), int(w * 0.16), 1180000)  # 外圈圆直径（项越多越收，防挤）
        pad = int(sd * 0.60)                                          # 外圈离版心边的留白（防贴边/出血）
        Rx = max((w - sd) // 2 - pad, int(w * 0.18))                  # 椭圆环横半径（用足宽屏）
        Ry = max((h - sd) // 2 - pad, int(h * 0.16))                  # 椭圆环纵半径
        angs = [-math.pi / 2 + i * (2 * math.pi / n) for i in range(n)]  # 从正上方起、顺时针均布
        spk = [(int(cx + Rx * math.cos(a)), int(cy + Ry * math.sin(a))) for a in angs]
        # —— ① 细连线（先画、置于节点之下；接口差异/异常 → 退化为只画节点，不崩）——
        try:
            from pptx.enum.shapes import MSO_CONNECTOR
            for sx, sy in spk:
                ln = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Emu(cx), Emu(cy), Emu(sx), Emu(sy))
                ln.line.color.rgb = _hex(GOLD)
                ln.line.width = Pt(1.25)
                ln.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        # —— ② 外圈节点（卡片色实心圆 + 强调描边 + 圈内短标签）——
        for i, (sx, sy) in enumerate(spk):
            p = pts[i]
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(sx - sd // 2), Emu(sy - sd // 2), Emu(sd), Emu(sd))
            _shape_fill(ov, NAVY_HI)
            ov.line.color.rgb = _hex(GOLD)
            ov.line.width = Pt(1.6)
            ov.shadow.inherit = False
            _it = _diagram_item(p, i)                                 # 形状内放短标签/序号，长文落底部图例（issue5·不丢数据、不撑爆圆）
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            tw, fsz, lab = _circle_text_fit(lab, sd)                  # 折行+缩字号，到下限仍装不下则截断加省略号，绝不溢出圆弧
            add_text(slide, sx - tw // 2, sy - sd // 2, tw, sd, [(lab, fsz, CREAM, bool(p.get("strong")))],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        # —— ③ 中心核心圆（强调色实心 + 白字核心标签），最后画＝压在连线交汇之上 ——
        core = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx - cd // 2), Emu(cy - cd // 2), Emu(cd), Emu(cd))
        _shape_fill(core, GOLD)
        core.line.color.rgb = _hex(CARD_BORDER if LIGHT else GOLD)
        core.line.width = Pt(1.2)
        core.shadow.inherit = False
        clab = (center_label or "核心").strip() or "核心"
        ctw = int(cd * 0.92)
        cfsz = 22
        while cfsz > 12 and _lines_at(clab, cfsz, ctw) * int(cfsz * 1.25 * _EMU_PER_PT) > cd - int(cd * 0.20):
            cfsz -= 1
        add_text(slide, cx - ctw // 2, cy - cd // 2, ctw, cd, [(clab, cfsz, "FFFFFF", True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_cycle(slide, points, x, y, w, h):
        """循环 / 闭环版式（cycle / closed-loop）：3~6 个节点圆沿椭圆环顺时针均布，相邻节点间一条带箭头的
        强调色连线、首尾相接成闭环——给"PDCA / 增长飞轮 / 闭环 / 生命周期 / 循环迭代"类内容做"周而复始"的
        环形呈现（与中心辐射的"核心+周边"、时间线的线性、漏斗的收敛都错开，凑版式多样、更专业）。
        节点强调色实心、白字标签居中、字号自适应；带箭头连线先画、两端被节点圆盖住＝看着像从节点边缘出入；
        箭头/连线接口异常优雅退化为只画节点、绝不崩（净室一贯打法）。"""
        import math
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        cx, cy = x + w // 2, y + h // 2
        nd = min(int(h * (0.30 - 0.013 * n)), int(w * 0.17), 1320000)  # 节点圆直径（项越多越收，防挤）
        pad = int(nd * 0.55)                                          # 离版心边留白（防贴边/出血）
        Rx = max((w - nd) // 2 - pad, int(w * 0.20))                  # 椭圆环横半径（无中心圆、比辐射略放大、用足宽屏）
        Ry = max((h - nd) // 2 - pad, int(h * 0.18))                  # 椭圆环纵半径
        angs = [-math.pi / 2 + i * (2 * math.pi / n) for i in range(n)]  # 从正上方起、顺时针均布
        node = [(int(cx + Rx * math.cos(a)), int(cy + Ry * math.sin(a))) for a in angs]
        # —— ① 带箭头连线（i→i+1、末→首闭环；缩到节点圆边缘外、两端被圆盖住；接口异常→只画节点，不崩）——
        try:
            from pptx.enum.shapes import MSO_CONNECTOR
            for i in range(n):
                ax, ay = node[i]
                bx, by = node[(i + 1) % n]
                dx, dy = bx - ax, by - ay
                dist = max(1, int(math.hypot(dx, dy)))
                ux, uy = dx / dist, dy / dist
                sx, sy = int(ax + ux * (nd * 0.52)), int(ay + uy * (nd * 0.52))   # 起点离开 a 圆
                ex, ey = int(bx - ux * (nd * 0.58)), int(by - uy * (nd * 0.58))   # 终点抵 b 圆边（留箭头空间）
                ln = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Emu(sx), Emu(sy), Emu(ex), Emu(ey))
                ln.line.color.rgb = _hex(ACCENT2)
                ln.line.width = Pt(1.6)
                ln.shadow.inherit = False
                try:  # 箭头：往线元素挂 <a:tailEnd type="triangle"/>，让方向一目了然（接口差异则退化为无头连线）
                    lnel = ln.line._get_or_add_ln()
                    lnel.append(lnel.makeelement(qn("a:tailEnd"), {"type": "triangle", "w": "med", "len": "med"}))
                except Exception:  # noqa: BLE001
                    pass
        except Exception:  # noqa: BLE001
            pass
        # —— ② 节点圆（强调色实心 + 白字标签）——
        for i, (sx, sy) in enumerate(node):
            p = pts[i]
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(sx - nd // 2), Emu(sy - nd // 2), Emu(nd), Emu(nd))
            _shape_fill(ov, GOLD)
            ov.line.color.rgb = _hex(CARD_BORDER if LIGHT else GOLD)
            ov.line.width = Pt(1.2)
            ov.shadow.inherit = False
            _it = _diagram_item(p, i)                                # 形状内放短标签/序号，长文落底部图例（issue5·不丢数据、不撑爆圆）
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            tw, fsz, lab = _circle_text_fit(lab, nd)                 # 折行+缩字号，到下限仍装不下则截断加省略号，绝不溢出圆弧
            add_text(slide, sx - tw // 2, sy - nd // 2, tw, nd, [(lab, fsz, "FFFFFF", True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_concentric(slide, points, x, y, w, h):
        """同心圆 / 圈层版式（concentric rings）：3~5 层同心圆带，最里一个强调色实心「核心圆」、外面每层一圈
        强调→次强调渐变的「圆环带（donut）」，层层向外包裹——给"核心圈/活跃圈/外围圈""圈层运营""洋葱模型"
        这类**由内而外、层层递进**叙事做呈现（与金字塔的竖向层级、中心辐射的核心+周边、循环的环形流转都错开）。
        points[0] 是最内核心、points[末] 是最外层；每层标签居中落在该环带顶弧内、白字、字号自适应；
        环带用 donut 形（精确空心圆环），渐变色 + 背景色细描边分隔，干净不糊。绘制异常优雅退化、绝不崩。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        cx, cy = x + w // 2, y + h // 2
        D = min(int(h * 0.94), int(w * 0.46))                  # 最外层直径（圆形，取版心短边为界、留侧白）
        R = D // 2
        def _bl(a, b, t):                                      # 两个十六进制色线性插值 → 渐变环带（核心→外层）
            a, b = a.lstrip("#"), b.lstrip("#")
            return "".join("%02X" % round(int(a[i:i + 2], 16) * (1 - t) + int(b[i:i + 2], 16) * t) for i in (0, 2, 4))
        # 从最外层往里画：外层先画、里层后画压在上面；donut 的空心恰好露出里层，环带等厚、互不遮挡。
        for k in range(n - 1, -1, -1):                        # k=0 最内核心 … k=n-1 最外层
            ro = int(R * (k + 1) / n)                          # 该层外半径
            do = ro * 2
            fill = _bl(GOLD, ACCENT2, (k / (n - 1)) if n > 1 else 0.0)
            if k == 0:                                         # 最内：实心核心圆
                shp = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx - ro), Emu(cy - ro), Emu(do), Emu(do))
            else:                                              # 其余：空心圆环（donut），环厚 = R/n
                shp = slide.shapes.add_shape(MSO_SHAPE.DONUT, Emu(cx - ro), Emu(cy - ro), Emu(do), Emu(do))
                try:
                    shp.adjustments[0] = 1.0 / (2.0 * (k + 1))  # 让环带内边恰接上一层外边＝等厚无缝
                except Exception:  # noqa: BLE001
                    pass
            _shape_fill(shp, fill)
            shp.line.color.rgb = _hex(NAVY)                    # 背景色细描边＝层与层之间一道干净缝
            shp.line.width = Pt(1.0)
            shp.shadow.inherit = False
        # 标签：核心层居中、外层各落在自己环带的「顶弧」中部，白字、按环厚自适应字号，绝不出血
        band = R / n
        for k in range(n):
            p = pts[k]
            _it = _diagram_item(p, k)                            # 环带内放短标签/序号，长文落底部图例（issue5·不丢数据、不撑爆环）
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            if k == 0:
                ly, lh, tw = cy - int(band), int(band * 2), int(band * 1.7)   # 核心：圆心
            else:
                rmid = int(R * (2 * k + 1) / (2 * n))           # 该环带中线半径
                ly, lh, tw = cy - rmid - int(band * 0.5), int(band), int(D * 0.6)  # 顶弧中部
            fsz, lab = _fit_label(lab, tw, lh, fmax=14)          # 缩字号，到下限仍装不下则截断加省略号，绝不溢出环带
            add_text(slide, cx - tw // 2, ly, tw, lh, [(lab, fsz, "FFFFFF", bool(p.get("strong")))],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_gauge(slide, points, x, y, w, h):
        """完成度 / 达成率 环形仪表盘（progress rings）：把一组"标签 + 百分比"画成并排的环形进度表盘——
        每个盘＝浅色底环(donut) + 鎏金进度弧(blockArc·从 12 点钟顺时针扫过 pct% 的角度) + 圆心大号百分比 +
        环下标签。给"区域达成率/项目完成度/KPI 完成情况"这类**清一色百分比**的页，一眼看出"完成了多少"。
        铁律：①圆心百分比是**始终可见的加粗数字**＝安全网，纵使个别阅读器不认 blockArc 预设、光看数字也读得懂；
        ②进度弧角度＝pct/100×360°（python-pptx 角度值＝度×0.6·起点 -90°＝正上方·顺时针）；满环(≥99.5%)改用
        整圈 donut 避免 blockArc 起止同角退化；③底环与进度弧同厚(0.16)＝严丝合缝对齐；④标签自适应字号绝不出血；
        ⑤所有形状创建包 try/except·个别绘制异常优雅退化、绝不整页崩。"""
        rings = []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _pct_split(p.get("text", ""))
            if sp:
                rings.append(sp)                       # (label, pct 0..100, disp 如"85%")
        rings = rings[:5]
        m = max(1, len(rings))
        cw = w // m
        gap_v = max(1, int(h * 0.03))
        lab_h = max(1, int(h * 0.18))
        D = max(1, min(int(cw * 0.9), h - lab_h - gap_v))
        thick = 0.16                                    # 环厚(占半径比)：底环与进度弧共用一个厚度＝对齐无缝
        block_h = D + gap_v + lab_h
        top = y + max(0, (h - block_h) // 2)
        track_fill = CARD_BORDER if LIGHT else NAVY_HI  # 底环＝浅色衬底（浅色主题用描边灰、深色主题用略亮海军蓝）
        lab_color = NAVY if LIGHT else CREAM            # 环下标签＝随主题深浅取深/浅字，落在页背景上
        for i, (label, pct, disp) in enumerate(rings):
            col_x = x + i * cw
            rx = col_x + (cw - D) // 2
            ry = top
            # ① 底环：浅色整圈 donut（未完成部分的底衬，衬出进度弧的"还差多少"）
            try:
                trk = slide.shapes.add_shape(MSO_SHAPE.DONUT, Emu(rx), Emu(ry), Emu(D), Emu(D))
                try:
                    trk.adjustments[0] = thick
                except Exception:  # noqa: BLE001
                    pass
                _shape_fill(trk, track_fill)
                trk.line.fill.background()
                trk.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            # ② 进度弧：鎏金·从正上方顺时针扫 pct%（满环用整圈 donut，避免 blockArc 起止同角退化成整圈）
            try:
                if pct >= 99.5:
                    prog = slide.shapes.add_shape(MSO_SHAPE.DONUT, Emu(rx), Emu(ry), Emu(D), Emu(D))
                    try:
                        prog.adjustments[0] = thick
                    except Exception:  # noqa: BLE001
                        pass
                    _shape_fill(prog, GOLD)
                    prog.line.fill.background()
                    prog.shadow.inherit = False
                elif pct > 0.5:
                    prog = slide.shapes.add_shape(MSO_SHAPE.BLOCK_ARC, Emu(rx), Emu(ry), Emu(D), Emu(D))
                    try:
                        prog.adjustments[0] = -90.0 * 0.6                          # 起点角＝正上方(-90°)·单位＝度×0.6
                        prog.adjustments[1] = (-90.0 + pct / 100.0 * 360.0) * 0.6  # 终点角＝顺时针扫过 pct% 圆周
                        prog.adjustments[2] = thick                               # 弧厚＝与底环同厚，严丝合缝
                    except Exception:  # noqa: BLE001
                        pass
                    _shape_fill(prog, GOLD)
                    prog.line.fill.background()
                    prog.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            # ③ 圆心大号百分比（单一 run·加粗·安全网：纵使进度弧不显示，光看数字也读得懂"完成多少"）
            vsz = max(15, min(34, int((D / _EMU_PER_PT) * 0.30)))
            tb = int(D * 0.66)                          # 文字框内切于环孔(孔径≈D×0.68)，不压环
            add_text(slide, rx + (D - tb) // 2, ry + (D - tb) // 2, tb, tb,
                     [(disp, vsz, GOLD, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # ④ 环下标签：自适应字号、绝不出血
            fsz, lab = _fit_label(label, cw, lab_h, fmax=15, fmin=11)
            add_text(slide, col_x, ry + D + gap_v, cw, lab_h, [(lab, fsz, lab_color, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, tight=True)

    def render_radar(slide, points, x, y, w, h):
        """能力雷达图：把一页"维度 + 分值"（_score_split 拆出）画成**原生蛛网/雷达图**——薄封装在已充分
        门禁过的 render_chart 之上（单序列雷达：描边 + 数据点 + 放射网格、无图例），复用成熟管道、风险低。
        维度取前 8 个（雷达轴过多会挤成一团）；不足 3 维不画（雷达至少三轴才成形），静默退出绝不产空壳。"""
        dims, vals = [], []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _score_split(p.get("text", ""))
            if sp:
                dims.append(sp[0])
                vals.append(sp[1])
        dims, vals = dims[:8], vals[:8]
        if len(dims) < 3:
            return
        try:
            render_chart(slide, {"type": "radar", "cats": dims, "series": [("得分", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_share(slide, points, x, y, w, h):
        """构成饼图：把一页"类别 + 占比/数值"（_share_split 拆出）画成**原生饼图**——薄封装在已充分门禁过的
        render_chart 之上（饼图逐切片上色、切片上直接标"类别名 + 百分比"、无坐标轴），复用成熟管道、风险低。
        类别取前 8 个（切片过多会挤成一团），不足 2 类不画（饼图至少两片才有"构成"意义），静默退出绝不产空壳。
        各片百分比由 render_chart 按各值占总和自动算，故传绝对值/百分比皆可。"""
        cats, vals = [], []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _share_split(p.get("text", ""))
            if sp:
                cats.append(sp[0])
                vals.append(sp[1])
        cats, vals = cats[:8], vals[:8]
        if len(cats) < 2:
            return
        try:
            render_chart(slide, {"type": "pie", "cats": cats, "series": [("占比", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_curve(slide, points, x, y, w, h):
        """趋势折线图：把一页"时段 + 数值"（_curve_split 拆出）画成**原生折线图**——薄封装在已充分门禁过的
        render_chart 之上（折线描边 + 顶点标记 + 坐标轴），复用成熟管道、风险低。时段取前 12 个（横轴过密会
        挤成一团），不足 2 段不画（折线至少两点才有"趋势"意义），静默退出绝不产空壳。数值原样入图（含负增长）。"""
        cats, vals = [], []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _curve_split(p.get("text", ""))
            if sp:
                cats.append(sp[0])
                vals.append(sp[1])
        cats, vals = cats[:12], vals[:12]
        if len(cats) < 2:
            return
        try:
            render_chart(slide, {"type": "line", "cats": cats, "series": [("趋势", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_area(slide, points, x, y, w, h):
        """累计/规模面积图：把一页"时段 + 数值"（_curve_split 拆出）画成**原生面积图**——薄封装在已充分门禁过的
        render_chart 之上（填充色块 + 坐标轴），与折线图共用同一套出图管道、只把图型换成面积，用填充面积强调"体量/累计
        随时间攒到多大"。时段取前 12 个，不足 2 段不画（面积至少两点才成形），静默退出绝不产空壳。数值原样入图。"""
        cats, vals = [], []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _curve_split(p.get("text", ""))
            if sp:
                cats.append(sp[0])
                vals.append(sp[1])
        cats, vals = cats[:12], vals[:12]
        if len(cats) < 2:
            return
        try:
            render_chart(slide, {"type": "area", "cats": cats, "series": [("规模", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_gantt(slide, points, x, y, w, h):
        """**甘特图 / 项目排期**：每行＝任务名（左列）+ 一段**工期条**；各条按「起-止」落在共享时间轴上——起点错开体现
        先后、条长即工期、并行任务上下对齐一眼看清。与对比条形图 render_bars「都从 0 起、比长短」本质不同：甘特条
        **起点各异**、比的是"时间占位"。给"项目排期/进度计划/实施计划/工期安排/施工进度/时间表"类内容用。任务名 / 时段
        标注字号自适应、绝不溢出；轴刻度自动取整（步长自适应≤8 格）；条色鎏金 / 铜橙交替；条上标注按填充亮度取深墨。"""
        import math
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            g = _gantt_split(p.get("text", ""))
            if g:
                rows.append(g)                       # (任务名, 起, 止, 时段显示串, 单位折天)
        n = len(rows)
        if n < 2:                                    # 少于两条排不成"甘特"，静默退出、绝不产空壳
            return
        rows = _gantt_normalize_units(rows)          # 混排单位（周/月/天…）→ 统一折算到天、落同一刻度；单位一致则原样（零回归）
        lo = min(r[1] for r in rows)
        hi = max(r[2] for r in rows)
        span = (hi - lo) or 1.0
        axis_h = int(h * 0.13)                        # 顶部时间轴带（放刻度数字）
        body_y = y + axis_h
        body_h = h - axis_h
        gap = int(body_h * 0.045)
        rowh = (body_h - gap * (n - 1)) // n
        barh = min(int(rowh * 0.54), 460000)
        label_w = int(w * 0.24)                       # 左列任务名宽
        track_x = x + label_w
        track_w = w - label_w - int(w * 0.04)
        cols = [GOLD, ACCENT2]
        # —— 时间轴刻度：lo..hi 取整、步长自适应（≤8 格），细竖网格线铺在最底（条画在其上、盖住线），顶部标数字 ——
        ilo, ihi = int(math.floor(lo)), int(math.ceil(hi))
        step = 1
        while (ihi - ilo) > 0 and (ihi - ilo) / step > 8:
            step += 1
        ticks = list(range(ilo, ihi + 1, step))
        if ticks and ticks[-1] != ihi:
            ticks.append(ihi)
        grid_col = CARD_BORDER if LIGHT else NAVY_HI
        for tv in ticks:
            gx = track_x + int(track_w * (tv - lo) / span)
            add_bar(slide, gx - 6000, body_y, 12000, body_h, grid_col)   # 细竖网格线
            add_text(slide, gx - int(w * 0.045), y, int(w * 0.09), axis_h,
                     [(str(tv), 12, MUTED if LIGHT else CREAM, False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        # —— 每行：任务名（左）+ 全宽浅轨道 + 工期条（按起点/工期定位）+ 条内 / 尾时段标注 ——
        for i, row in enumerate(rows):
            name, s, e, disp = row[0], row[1], row[2], row[3]
            ry = body_y + i * (rowh + gap)
            by0 = ry + (rowh - barh) // 2
            add_text(slide, x, ry, label_w - int(w * 0.02), rowh,
                     [(name, SZ_BODY, TEXT_LIGHT if LIGHT else CREAM, False)], anchor=MSO_ANCHOR.MIDDLE)
            # 全宽浅轨道（示整条时间跨度，条落其上）
            tr = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(track_w), Emu(barh))
            tr.fill.solid()
            tr.fill.fore_color.rgb = _hex(CARD_BORDER if LIGHT else NAVY_HI)
            tr.line.fill.background()
            tr.shadow.inherit = False
            try:
                tr.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            # 工期条：起点按 (起-lo)/span，长度按 (止-起)/span（给个可读最小长，量级悬殊也看得见）
            bx0 = track_x + int(track_w * (s - lo) / span)
            bw0 = max(int(track_w * 0.035), int(track_w * (e - s) / span))
            bar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(bx0), Emu(by0), Emu(bw0), Emu(barh))
            _shape_fill(bar, cols[i % 2])
            bar.line.fill.background()
            bar.shadow.inherit = False
            try:
                bar.adjustments[0] = 0.4
            except Exception:  # noqa: BLE001
                pass
            # 时段标注：条够宽落条内居中（深墨按填充亮度取，处处读得清）；太窄则落条外——优先右侧，
            #  但末尾任务贴右边、右侧放不下时**改落条左侧、右对齐**，绝不把标注推出版心右缘（用户 2026-07-11
            #  无头全版式体检抓到：「第7-8周」这类最后一段工期条在时间轴最右端，标注右置会越界到 101.9%）。
            if bw0 >= int(track_w * 0.16):
                add_text(slide, bx0, by0, bw0, barh, [(disp, 12, _ink_for(cols[i % 2]), True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            else:
                lbl_w = int(w * 0.15)
                lbl_gap = int(w * 0.008)
                lbl_x = bx0 + bw0 + lbl_gap
                if lbl_x + lbl_w > x + w:                 # 右侧越界 → 落条左侧、右对齐紧贴条头（左侧轨道恒有空位、不撞任务名）
                    add_text(slide, max(x, bx0 - lbl_gap - lbl_w), ry, lbl_w, rowh,
                             [(disp, 12, GOLD, True)], align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.MIDDLE)
                else:
                    add_text(slide, lbl_x, ry, lbl_w, rowh,
                             [(disp, 12, GOLD, True)], anchor=MSO_ANCHOR.MIDDLE)

    def render_waterfall(slide, points, x, y, w, h):
        """**瀑布图 / 桥图**：一排纵向浮动柱——不带号者＝"总额"落地柱（自 0 起、中性灰），带号者＝"增减量"浮动柱
        （从上一运行合计接力·增鎏金/减铜橙），柱间以细连接线相接、底部零基线作参照——一眼看清"从哪来、每项加减
        多少、到哪去"（营收→各项成本→净利、期初→增减→期末这类财务桥最合适）。由 _waterfall_split 判定每柱是总额
        还是增减；与对比条形图 render_bars「都从 0 起、比长短」本质不同：瀑布柱**起点随运行合计浮动**、比的是接力叠加。"""
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            wf = _waterfall_split(p.get("text", ""))
            if wf:
                rows.append(wf)
        n = len(rows)
        if n < 2:
            return
        # 逐柱算高低区间与运行合计：总额柱 0→值、增减柱 run→run+值；记 run_after 供连接线落点
        cols = []
        run = 0.0
        for (label, value, signed, disp) in rows:
            if not signed:                              # 总额：落地柱（0 → value）
                lo_v, hi_v, kind = min(0.0, value), max(0.0, value), "total"
                run = value
            else:                                       # 增减：浮动柱（run → run+value）
                start, end = run, run + value
                lo_v, hi_v = min(start, end), max(start, end)
                kind = "inc" if value >= 0 else "dec"
                run = end
            cols.append((label, disp, lo_v, hi_v, kind, run))
        vmin = min(0.0, min(c[2] for c in cols))
        vmax = max(0.0, max(c[3] for c in cols))
        span = (vmax - vmin) or 1.0
        cat_h = int(h * 0.14)                            # 底部类别名带
        lab_h = int(cat_h * 0.92)                        # 数值标注带高
        # 顶/底各留一条「标注带」空当：正值标注恒落柱顶上方、负值标注恒落柱底下方，
        # 一律在柱身之外的页面底色上——绝不因某柱触顶/触底被夹回柱身、与同色柱融为一体看不见。
        cat_top = y + h - cat_h                          # 底部类别名带的顶沿（固定贴底）
        plot_y = y + lab_h                               # 绘图区顶部下移一条标注带
        plot_h = max(int(h * 0.2), cat_top - lab_h - plot_y)  # 底部同样留一条标注带

        def _Y(v):                                       # 值→纵坐标（EMU 向下增：顶=vmax、底=vmin）
            return plot_y + int(plot_h * (vmax - v) / span)

        gap = int(w * 0.03)
        colw = (w - gap * (n - 1)) // n
        barw = min(colw, int(w * 0.14))
        pad = (colw - barw) // 2
        kind_col = {"total": CHART_NEUTRAL, "inc": GOLD, "dec": ACCENT2}
        y0 = _Y(0.0)                                     # 零基线（浅）
        add_bar(slide, x, y0 - 6000, w, 12000, CARD_BORDER if LIGHT else NAVY_HI)
        for i, (label, disp, lo_v, hi_v, kind, run_after) in enumerate(cols):
            cx = x + i * (colw + gap) + pad
            top_y, bot_y = _Y(hi_v), _Y(lo_v)
            colh = max(int(plot_h * 0.012), bot_y - top_y)  # 极小增减量也留一条可见薄柱
            col = kind_col.get(kind, GOLD)
            bar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx), Emu(top_y), Emu(barw), Emu(colh))
            _shape_fill(bar, col)
            bar.line.fill.background()
            bar.shadow.inherit = False
            try:
                bar.adjustments[0] = 0.12
            except Exception:  # noqa: BLE001
                pass
            # 数值标注：正区落柱顶上方标注带、负区落柱底下方标注带（恒在柱身之外的页面底色上）；增减取方向色、总额取鎏金
            ly = max(y, top_y - lab_h) if hi_v >= 0 else min(cat_top - lab_h, bot_y)
            add_text(slide, cx - pad, ly, colw, lab_h,
                     [(disp, 12, (ACCENT2 if kind == "dec" else GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 类别名（底部带·安静小字·固定贴底）
            add_text(slide, cx - pad, cat_top + int(cat_h * 0.06), colw, cat_h - int(cat_h * 0.12),
                     [(label, 12, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 连接线：到下一柱的运行合计水平（细中性灰·把接力关系连起来）
            if i < n - 1:
                cyl = _Y(run_after)
                x_from = cx + barw
                x_to = x + (i + 1) * (colw + gap) + pad
                if x_to > x_from:
                    add_bar(slide, x_from, cyl - 5000, x_to - x_from, 10000, CHART_NEUTRAL)

    def render_bullet(slide, points, x, y, w, h):
        """**子弹图 / 目标达成条**：每个指标一条水平轨——安静浅色轨底作量程背景、实心测量条＝实际值（达标鎏金 /
        未达标铜橙、越过刻度线即超额）、竖刻度线＝目标值（主题标题色·始终高对比·与测量条分色）、右侧标"实际 / 目标"。
        一眼看清"做到了多少 vs 该做到多少（可超额）"（销售/回款/新客 等 KPI 对标最合适）。由 _bullet_split 拆"指标：
        实际/目标"；与完成度环 render_gauge（单个 0..100 完成度）本质不同：子弹比的是**两个绝对值**、且实际可超目标。"""
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            b = _bullet_split(p.get("text", ""))
            if b:
                rows.append(b)
        n = len(rows)
        if n < 2:
            return
        row_h = h // n
        lab_w = int(w * 0.24)                            # 左：指标名（右对齐靠近轨）
        val_w = int(w * 0.17)                            # 右：实际/目标 数值注解
        gap = int(w * 0.02)
        track_x = x + lab_w + gap
        track_w = max(w - lab_w - val_w - gap * 2, int(w * 0.4))
        for i, (label, actual, target, da, dt) in enumerate(rows):
            cy = y + i * row_h
            scale = (max(actual, target) * 1.15) or 1.0  # 各指标各自量程（不同单位不可比），留 15% 余量好让刻度线不贴边
            met = actual >= target
            # 轨底（安静浅色·像量程背景）
            band_h = int(row_h * 0.46)
            band_y = cy + (row_h - band_h) // 2
            track = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(band_y), Emu(track_w), Emu(band_h))
            _shape_fill(track, CARD_BORDER if LIGHT else NAVY_HI)
            track.line.fill.background()
            track.shadow.inherit = False
            try:
                track.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            # 测量条（实际值·达标鎏金/未达标铜橙·居中细条，越过刻度线即超额）
            bar_h = max(int(band_h * 0.56), 1)
            bar_y = cy + (row_h - bar_h) // 2
            bar_w = max(int(track_w * min(actual, scale) / scale), int(track_w * 0.008))
            mbar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(bar_y), Emu(bar_w), Emu(bar_h))
            _shape_fill(mbar, GOLD if met else ACCENT2)
            mbar.line.fill.background()
            mbar.shadow.inherit = False
            try:
                mbar.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            # 目标刻度线（竖·比轨略高·主题标题色高对比·与测量条分色）
            tickw = max(int(w * 0.005), 12000)
            tx = track_x + int(track_w * min(target, scale) / scale) - tickw // 2
            tick_h = int(row_h * 0.72)
            tick_y = cy + (row_h - tick_h) // 2
            add_bar(slide, tx, tick_y, tickw, tick_h, TEXT_LIGHT)
            # 左：指标名（右对齐·靠近轨·安静小字）
            add_text(slide, x, cy, lab_w, row_h, [(label, 13, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 右：实际 / 目标（实际按达标着色、目标安静小字）
            add_text(slide, x + w - val_w, cy, val_w, row_h,
                     [(da, 14, (GOLD if met else ACCENT2), True), ("  /  " + dt, 11, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_dumbbell(slide, points, x, y, w, h):
        """**哑铃图 / 连接点对比图**：每类别一条量程轴——安静浅色细轨作量程背景、两点间一段连线（连线长即差距·中性灰
        作背景不抢眼）、前值铜橙圆点 + 后值鎏金圆点（点描主题标题色细边·与轨分明）、左侧类别名右对齐、右侧标"前值 → 后值"。
        所有类别**共用一条量程轴**（同 scale·比得出跨类别高低），一眼看清各类别"从多少到多少、差距多大"（各区域 去年 vs
        今年、各产品 计划 vs 实际 最合适）。由 _dumbbell_split 拆"类别：前 vs 后"；与子弹图 render_bullet（实际/目标·可超额·
        单测量条对竖刻度线）刻意分工：哑铃两值**对等**（谁大谁小都行、都画点）、看的是两状态间的位移与差距。"""
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            d = _dumbbell_split(p.get("text", ""))
            if d:
                rows.append(d)
        n = len(rows)
        if n < 2:
            return
        row_h = h // n
        lab_w = int(w * 0.22)                            # 左：类别名（右对齐靠近轨）
        val_w = int(w * 0.20)                            # 右：前值 → 后值 注解（两值故略宽于子弹）
        gap = int(w * 0.02)
        track_x = x + lab_w + gap
        track_w = max(w - lab_w - val_w - gap * 2, int(w * 0.4))
        scale = (max(max(va, vb) for _lb, va, vb, _da, _db in rows) * 1.1) or 1.0  # **共享量程**：所有类别同轴可比，留 10% 余量好让点不贴边
        dot_d = min(int(row_h * 0.42), int(w * 0.032))   # 圆点直径（受行高与整宽双限·不过大）
        dot_d = max(dot_d, 90000)
        for i, (label, va, vb, da, db) in enumerate(rows):
            cy = y + i * row_h
            mid_y = cy + row_h // 2
            # 量程细轨（安静浅色·作背景量程）
            band_h = max(int(row_h * 0.10), 18000)
            band_y = mid_y - band_h // 2
            track = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(band_y), Emu(track_w), Emu(band_h))
            _shape_fill(track, CARD_BORDER if LIGHT else NAVY_HI)
            track.line.fill.background()
            track.shadow.inherit = False
            try:
                track.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            # 两值在共享量程轴上的位置（点心 x）
            xa = track_x + int(track_w * min(va, scale) / scale)
            xb = track_x + int(track_w * min(vb, scale) / scale)
            x_lo, x_hi = (xa, xb) if xa <= xb else (xb, xa)
            # 连线（两点间·中性灰·连线长即差距）——先画，令圆点覆其上
            conn_h = max(int(band_h * 0.9), 12000)
            if x_hi > x_lo:
                add_bar(slide, x_lo, mid_y - conn_h // 2, x_hi - x_lo, conn_h, CHART_NEUTRAL)
            # 两个圆点：前值铜橙、后值鎏金（都描主题标题色细边·与轨/连线分明）
            for cx_center, color in ((xa, ACCENT2), (xb, GOLD)):
                dot = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx_center - dot_d // 2), Emu(mid_y - dot_d // 2), Emu(dot_d), Emu(dot_d))
                _shape_fill(dot, color)
                dot.line.color.rgb = _hex(TEXT_LIGHT)
                dot.line.width = Pt(0.75)
                dot.shadow.inherit = False
            # 左：类别名（右对齐·靠近轨·安静小字）
            add_text(slide, x, cy, lab_w, row_h, [(label, 13, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 右：前值 → 后值（前值铜橙、后值鎏金·中间柔和箭头）
            add_text(slide, x + w - val_w, cy, val_w, row_h,
                     [(da, 13, ACCENT2, True), ("  →  ", 11, (MUTED if LIGHT else CREAM), False), (db, 13, GOLD, True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_diagram_legend(slide, items, x, y, w, h):
        """图示版式（中心辐射 / 循环 / 同心圆 / 维恩）底部统一图例：一张半透圆角卡，逐项「鎏金圆点 +
        标签(加粗) + 说明(柔和色)」，项数 ≥4 自动两列、否则单列；说明文字自适应字号绝不溢出本格。
        这些版式的圈 / 环里只放得下短标签，说明若不在这里补齐就被悄悄丢了——本图例兜住（§5d 绝不丢数据）。"""
        items = [it for it in (items or []) if it]
        n = len(items)
        if n == 0 or w <= 0 or h <= 0:
            return
        add_card_panel(slide, x, y, w, h, border=True, alpha=90, radius=0.06)
        cols = 2 if n >= 4 else 1
        rows = (n + cols - 1) // cols
        pad = int(min(w, h) * 0.05)                       # 卡内留白
        col_gap = int(w * 0.04)
        col_w = (w - 2 * pad - col_gap * (cols - 1)) // cols
        row_h = (h - 2 * pad) // rows
        dot = min(int(row_h * 0.20), 120000)              # 鎏金圆点直径
        for i, (lab, desc, strong) in enumerate(items):
            r, c = i // cols, i % cols                    # 行优先：①② / ③④ / ⑤
            cx0 = x + pad + c * (col_w + col_gap)
            ry = y + pad + r * row_h
            dy = ry + (row_h - dot) // 2
            try:                                          # 鎏金圆点（接口异常优雅退化为只留文字，绝不崩）
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx0), Emu(dy), Emu(dot), Emu(dot))
                ov.fill.solid(); ov.fill.fore_color.rgb = _hex(GOLD)
                ov.line.fill.background(); ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            tx = cx0 + dot + int(col_w * 0.04)
            tw = cx0 + col_w - tx
            # 分隔符：无说明→无；标签是序号标记①②③(显示宽≤2)→空格「① 全文」；普通标签「标签：说明」（issue5 长标签走序号+全文）
            sep = ("" if not desc else (" " if _disp_len(lab) <= 2 else "："))
            lsz = 12                                      # 标签＋说明同字号、装不下就一起缩，整段绝不溢出本格
            while lsz > 9 and _lines_at(lab + sep + desc, lsz, tw) * int(lsz * 1.32 * _EMU_PER_PT) > row_h:
                lsz -= 1
            parts = [(lab + sep, lsz, TEXT_LIGHT, True)]
            if desc:
                parts.append((desc, lsz, (MUTED if LIGHT else CREAM), False))
            add_text(slide, tx, ry, tw, row_h, [parts],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2, tight=True)

    def _reserve_legend(slide, points, x, y, w, h):
        """图示版式统一兜底：要点带「说明」时，在版心底部画一条图例、返回上方图形可用的（缩减后）高度；
        全是无说明短标签则不画、原样返回 h（大图保持清爽、零回归）。中心辐射 / 循环 / 同心圆 / 维恩共用一处。"""
        items = _diagram_descs(points)
        if not items:
            return h
        leg_h = _legend_strip_h(len(items), h)
        gap = int(h * 0.03)
        render_diagram_legend(slide, items, x, y + h - leg_h, w, leg_h)
        return max(int(h * 0.5), h - leg_h - gap)

    def render_venn(slide, points, x, y, w, h):
        """维恩 / 交集版式（Venn）：2~3 个**半透明**强调色圆相互交叠，交叠处自然加深＝"交集 / 共同点"——
        给"两者的交集""三方共赢的交汇点""核心竞争力＝技术∩市场∩团队"这类**交集 / 重叠**叙事做呈现
        （别的版式都没有"交集"语义，真缺的一块）。各集合标签落在自己外侧不重叠的弧瓣里、字号自适应绝不出血；
        深主题白字、浅主题深字，圆的描边与字同向取反色＝两套主题都读得清。半透明靠往填充色注入 `<a:alpha>`
        （已实测 python-pptx 1.0.2 + LibreOffice 真渲染出叠色）；注入异常优雅退化为不透明圆、绝不崩。"""
        pts = [p for p in points if isinstance(p, dict)][:3]
        n = min(3, max(2, len(pts)))                           # 维恩 2~3 集（上面门控已保证）
        cxc, cyc = x + w // 2, y + h // 2
        def _mix(a, b, t):                                     # 两十六进制色线性插值（取第三色 / 让 2~3 圆同族渐变）
            a, b = a.lstrip("#"), b.lstrip("#")
            return "".join("%02X" % round(int(a[i:i + 2], 16) * (1 - t) + int(b[i:i + 2], 16) * t) for i in (0, 2, 4))
        if n == 2:
            d = min(int(w / 1.62 * 0.94), int(h * 0.9))        # 两圆并列、心距≈0.62d → 交叠约 0.38d
            dist = int(d * 0.62)
            centers = [(cxc - dist // 2, cyc), (cxc + dist // 2, cyc)]
            lab_pos = [(centers[0][0] - int(d * 0.24), cyc), (centers[1][0] + int(d * 0.24), cyc)]  # 各自外侧弧瓣
            cols = [GOLD, ACCENT2]
        else:                                                  # n == 3：等边三角排布（顶 + 左下 + 右下），三圆共交于中心
            d = min(int(w * 0.5), int(h * 0.56))
            oc = int(d * 0.36)                                 # 圆心到中心的偏移（越小交叠越多）
            ox = int(oc * 0.866)
            centers = [(cxc, cyc - oc), (cxc - ox, cyc + oc // 2), (cxc + ox, cyc + oc // 2)]
            lab_pos = [(cxc, cyc - oc - int(d * 0.24)),        # 顶圆上瓣
                       (cxc - ox - int(d * 0.18), cyc + oc // 2 + int(d * 0.22)),   # 左下圆左下瓣
                       (cxc + ox + int(d * 0.18), cyc + oc // 2 + int(d * 0.22))]   # 右下圆右下瓣
            cols = [GOLD, _mix(GOLD, ACCENT2, 0.5), ACCENT2]   # 同族三色，半透明叠加后层次自然
        line_col = NAVY if LIGHT else "FFFFFF"                 # 描边：浅主题用深色、深主题用白——两套都勾得出圆廓
        for k in range(n):
            ccx, ccy = centers[k]
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ccx - d // 2), Emu(ccy - d // 2), Emu(d), Emu(d))
            _shape_fill(ov, cols[k])                           # 维恩圆走统一填充带(15%~30%透)；交叠处仍透出叠色＝交集
            ov.line.color.rgb = _hex(line_col)
            ov.line.width = Pt(1.5)
            ov.shadow.inherit = False
        lab_col = NAVY if LIGHT else "FFFFFF"                  # 字色同描边逻辑：浅主题深字、深主题白字
        for k in range(n):
            p = pts[k] if k < len(pts) else {}
            _it = _diagram_item(p, k)                            # 圆瓣内放短标签/序号，长文落底部图例（issue5·不丢数据、不撑爆圆）
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            lx, ly = lab_pos[k]
            tw, lh = int(d * 0.6), int(d * 0.34)
            fsz, lab = _fit_label(lab, tw, lh, fmax=15)          # 缩字号，到下限仍装不下则截断加省略号，绝不溢出圆瓣
            add_text(slide, lx - tw // 2, ly - lh // 2, tw, lh, [(lab, fsz, lab_col, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_orgtree(slide, points, x, y, w, h, root_label=""):
        """组织架构 / 树形层级版式（org / hierarchy tree）：顶部一个强调色「根节点」框，自上而下用「竖干 + 横母线 +
        各子节点支线」连到底部一排 2~6 个子节点框（干净的组织图母线，绝不错乱）——给"组织架构 / 团队架构 /
        治理结构 / 股权结构 / 汇报关系"类内容做"上下级分级"呈现。与金字塔(堆叠梯形层级)、中心辐射(放射状)都不同：
        真正的**树形分叉**结构，真缺的一块。根标签由 `_org_root_label(标题)` 萃取。连线先画、端点被节点框盖住＝
        看着边到边相连；连线接口异常优雅退化为只画节点、绝不崩（净室一贯打法）。子节点支持"标签：说明"
        （标签加粗 + 说明小字）、字号自适应绝不溢出；深浅主题都跟色。**直线连线 + 圆角矩形节点框＝本版式独有标记**
        （中心辐射/循环也有连线但节点是椭圆、无圆角矩形；普通宫格有圆角矩形但无连线）。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        cxc = x + w // 2
        root_w = int(w * 0.32)
        root_h = int(h * 0.21)
        root_y = y
        gap = int(w * 0.028)
        child_w = min((w - gap * (n - 1)) // max(1, n), int(w * 0.28))
        total_w = child_w * n + gap * (n - 1)
        child_h = int(h * 0.33)
        child_y = y + h - child_h
        first_x = cxc - total_w // 2
        centers = [first_x + i * (child_w + gap) + child_w // 2 for i in range(n)]
        root_bottom = root_y + root_h
        rail_y = root_bottom + int((child_y - root_bottom) * 0.45)   # 横向母线高度（根底下方、子顶上方）
        # —— ① 母线式连线（竖干 + 一条横母线 + 各子节点垂直支线）＝干净的组织图，全用直线连接符共线、绝不错乱；
        #     接口异常优雅退化为只画节点、绝不崩（净室一贯打法）。直线 + 圆角矩形节点框＝本版式独有标记。——
        try:
            from pptx.enum.shapes import MSO_CONNECTOR

            def _seg(x1, y1, x2, y2):
                ln = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Emu(x1), Emu(y1), Emu(x2), Emu(y2))
                ln.line.color.rgb = _hex(GOLD)
                ln.line.width = Pt(1.25)
                ln.shadow.inherit = False

            _seg(cxc, root_bottom, cxc, rail_y)                     # 竖干：根底 → 母线
            if n > 1:
                _seg(centers[0], rail_y, centers[-1], rail_y)       # 横母线：最左子 → 最右子，一条贯穿
            for ccx in centers:
                _seg(ccx, rail_y, ccx, child_y)                     # 各支线：母线 → 子节点顶
        except Exception:  # noqa: BLE001
            pass
        # —— ② 根节点框（强调色实心 + 白字，最后画压在连线竖干顶端）——
        rt = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cxc - root_w // 2), Emu(root_y), Emu(root_w), Emu(root_h))
        try:
            rt.adjustments[0] = 0.12
        except Exception:  # noqa: BLE001
            pass
        _shape_fill(rt, GOLD)
        rt.line.color.rgb = _hex(CARD_BORDER if LIGHT else GOLD)
        rt.line.width = Pt(1.0)
        rt.shadow.inherit = False
        rlab = (root_label or "总部").strip() or "总部"
        rfsz = 20
        while rfsz > 12 and _lines_at(rlab, rfsz, root_w) * int(rfsz * 1.25 * _EMU_PER_PT) > root_h - int(root_h * 0.2):
            rfsz -= 1
        add_text(slide, cxc - root_w // 2, root_y, root_w, root_h, [(rlab, rfsz, "FFFFFF", True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        # —— ③ 子节点框（卡片底 + 标签加粗 + 说明小字）——
        for i, ccx in enumerate(centers):
            p = pts[i]
            bx0 = ccx - child_w // 2
            add_card_panel(slide, bx0, child_y, child_w, child_h, border=True, alpha=90, radius=0.08)
            head, body = _label_split(p.get("text", ""))
            had_both = bool(head and body)
            head = (head or body or p.get("text", "")).strip()
            body = body.strip() if had_both else ""
            innerw = child_w - int(child_w * 0.14)
            innerx = bx0 + int(child_w * 0.07)
            if body:
                hf = 15
                while hf > 10 and _lines_at(head, hf, innerw) * int(hf * 1.3 * _EMU_PER_PT) > int(child_h * 0.4):
                    hf -= 1
                add_text(slide, innerx, child_y + int(child_h * 0.12), innerw, int(child_h * 0.4),
                         [(head, hf, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
                bf = 11
                while bf > 8 and _lines_at(body, bf, innerw) * int(bf * 1.28 * _EMU_PER_PT) > int(child_h * 0.42):
                    bf -= 1
                add_text(slide, innerx, child_y + int(child_h * 0.52), innerw, int(child_h * 0.42),
                         [(body, bf, CREAM, False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)
            else:
                hf = 16
                while hf > 10 and _lines_at(head, hf, innerw) * int(hf * 1.3 * _EMU_PER_PT) > child_h - int(child_h * 0.2):
                    hf -= 1
                # 无冒号子节点：整条原文一个框，盖出身供页内直改（上方 had_both 分支拆了标签＋说明、回读拼不回原文故不盖）。
                add_text(slide, innerx, child_y, innerw, child_h, [(head, hf, GOLD, True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True,
                         name=_verbatim_name(p, head))

    def render_compare(slide, points, x, y, w, h):
        """方案 / 定价对比版式（comparison / pricing columns）：2~4 个并排「方案列」，每列顶部一个强调色
        圆角页眉条（round2SameRect＝仅上方两角圆、像价目表的列头标签）压在白底卡上沿，列头放方案名（白字加粗），
        卡内逐条列出该方案的卖点 / 功能（"标签：说明"的说明按 、，/／;； 等切成要点行、带圆点）。给"套餐 / 定价 /
        版本对比 / 方案对比 / 选型 / 竞品对比"类内容做"并排逐项对照"。与双栏(2~3 段并列正文)、原生表格(数据网格)
        都不同：这是**价目表 / 选型表**式的纵向方案列。仅含显式"推荐 / 热门 / 首选 / 最受欢迎 / 爆款 / 主推"字样的
        那列用次强调色页眉 + 描边加重突出（导购视线落点）；档位名本身（基础 / 专业 / 旗舰版）不触发高亮，避免一页
        多列同时高亮稀释"主推"焦点。**round2SameRect 页眉条＝本版式独有标记**（别处版式都不产出"仅上两角圆"
        的矩形）。说明缺失时只留列头、绝不崩；字号按要点行数自适应、绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        gap = int(w * 0.03)
        col_w = (w - gap * (n - 1)) // n
        total_w = col_w * n + gap * (n - 1)
        first_x = x + (w - total_w) // 2
        # —— 内容稀疏时收紧方案列高度并垂直居中（用户 2026-06-25：白底列下半别大片空荡）：估卖点行数最多
        #    那列的高度（页眉 + 各功能行），把整条版心收成居中带；卖点多时原样返回、稠密页零回归。
        _sep0 = re.compile(r"[、，,;；/／\n]+")
        _feat_h = 0
        for _p in pts:
            _h2, _b2 = _label_split(_p.get("text", ""))
            _feats0 = [s for s in _sep0.split(_b2) if s.strip()] if (_h2 and _b2) else []
            _feat_h = max(_feat_h, len(_feats0) * int(13 * 1.95 * _EMU_PER_PT))
        y, h = _center_band(y, h, int(h * 0.17) + _feat_h + int(h * 0.18), min_frac=0.5)
        head_h = int(h * 0.17)
        body_y = y + head_h
        body_h = h - head_h
        _sep = re.compile(r"[、，,;；/／\n]+")
        for i in range(n):
            p = pts[i]
            cx0 = first_x + i * (col_w + gap)
            head, body = _label_split(p.get("text", ""))
            had_both = bool(head and body)
            head = (head or body or p.get("text", "")).strip()
            body = body.strip() if had_both else ""
            full = p.get("text", "") or ""
            recommended = bool(re.search(r"推荐|热门|首选|最受欢迎|爆款|主推|限时", full))
            hdr_col = ACCENT2 if recommended else GOLD
            # —— 先画白底卡，再画页眉压在卡顶（页眉下沿与卡上沿对齐＝一根完整方案柱）——
            panel = add_card_panel(slide, cx0, body_y, col_w, body_h, border=True, alpha=92, radius=0.05)
            if recommended:
                panel.line.color.rgb = _hex(ACCENT2)
                panel.line.width = Pt(1.75)
            hdr = slide.shapes.add_shape(MSO_SHAPE.ROUND_2_SAME_RECTANGLE, Emu(cx0), Emu(y), Emu(col_w), Emu(head_h))
            try:
                hdr.adjustments[0] = 0.20
            except Exception:  # noqa: BLE001
                pass
            _shape_fill(hdr, hdr_col)
            hdr.line.fill.background()
            hdr.shadow.inherit = False
            innerw = col_w - int(col_w * 0.16)
            innerx = cx0 + int(col_w * 0.08)
            hf = 16
            while hf > 11 and _lines_at(head, hf, innerw) * int(hf * 1.25 * _EMU_PER_PT) > head_h - int(head_h * 0.25):
                hf -= 1
            add_text(slide, cx0, y, col_w, head_h, [(head, hf, "FFFFFF", True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            feats = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            if feats:
                avail_h = body_h - int(body_h * 0.16)
                fsz = 13
                while fsz > 9 and len(feats) * int(fsz * 1.95 * _EMU_PER_PT) > avail_h:
                    fsz -= 1
                runs = [("·  " + f, fsz, CREAM, False) for f in feats]
                add_text(slide, innerx, body_y + int(body_h * 0.08), innerw, avail_h, runs,
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=6)

    def render_chain(slide, points, x, y, w, h):
        """流程箭头链 / 价值链版式（chevron ribbon / value chain）：3~6 个首尾相扣的箭头段横向铺开——
        首段用五边形(home plate：左平右尖)起头、其余用 V 形箭头(chevron：左凹右尖)逐段咬合，连成一条从左到右
        的有向链条；每段一个强调色箭头 + 居中环节名（墨色按填充亮度自动取＝亮箭头上落深墨，处处读得清），
        相邻段鎏金 / 次强调色交替。给"价值链 / 产业链 / 供应链 / 业务链 / 上下游…"类内容做"环节逐级传递"的链式视觉
        （与漏斗的纵向收敛、时间线的步骤编号都不同，更"横向链路 / 上下游"语义）。每条可带"环节：说明"——说明落在
        对应箭头正下方的小注里。箭头用内置 chevron / homePlate 形状（**本版式独有标记**、处处渲染一致）；创建异常
        优雅退化为并排圆角条——绝不崩；环节名字号自适应、绝不溢出；深浅主题都跟色、强调色交替。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        splits = [_label_split(p.get("text", "")) for p in pts]      # 任一段含"环节：说明"就开一条注解行
        has_cap = any(head and body for head, body in splits)
        if has_cap:                                                  # 有注解：箭头偏上、下方留注解
            band_h = min(int(h * 0.42), int(H * 0.20))
            band_y = y + int(h * 0.03)
            cap_y = band_y + band_h + int(h * 0.06)
            cap_h = max(int(h * 0.16), y + h - cap_y)
        else:                                                        # 无注解：箭头带垂直居中
            band_h = min(int(h * 0.5), int(H * 0.22))
            band_y = y + (h - band_h) // 2
            cap_y = cap_h = 0
        depth = int(band_h * 0.5)                                    # 尖深＝0.5×高（与 chevron/homePlate 内置 adj=0.5 吻合，咬合无缝）
        overlap = depth                                             # 咬合量＝尖深：前段尖正好填满后段凹口
        segw = (w + overlap * (n - 1)) // n                          # 铺满整宽：最右端正好落在 x+w
        cols = [GOLD, ACCENT2]
        for i, (p, (head, body)) in enumerate(zip(pts, splits)):
            seg_x = x + i * (segw - overlap)
            col = cols[i % 2]
            name = (head if (head and body) else (p.get("text", "") or "")).strip()
            cap = body.strip() if (head and body) else ""
            try:                                                    # 首段五边形起头、其余 V 形箭头咬合
                shp = slide.shapes.add_shape(
                    MSO_SHAPE.PENTAGON if i == 0 else MSO_SHAPE.CHEVRON,
                    Emu(seg_x), Emu(band_y), Emu(segw), Emu(band_h))
                try:
                    shp.adjustments[0] = 0.5
                except Exception:  # noqa: BLE001
                    pass
                _shape_fill(shp, col)
                shp.line.fill.background()
                shp.shadow.inherit = False
            except Exception:  # noqa: BLE001 退化：并排圆角条（仍横向链、仍交替色，绝不崩）
                bar = add_card_panel(slide, seg_x, band_y, segw - overlap, band_h, border=True, alpha=100, radius=0.08)
                _shape_fill(bar, col)
            # —— 环节名落在箭头"实体段"内（躲开左凹口与右尖、也躲开被后段盖住的咬合区），深墨按填充亮度自动取 ——
            left_i = seg_x + (depth if i > 0 else int(band_h * 0.14))
            right_i = seg_x + segw - (overlap if i < n - 1 else depth)
            inner_w = max(right_i - left_i, int(band_h * 0.6))
            ink = _ink_for(col)
            fsz = 16
            while fsz > 11 and _lines_at(name, fsz, inner_w) * int(fsz * 1.28 * _EMU_PER_PT) > band_h - int(band_h * 0.18):
                fsz -= 1
            # 环节名整框装 name（无冒号＝整条原文）才盖出身供页内直改；「环节：说明」时 name＝环节名(半截)、说明另落注解行 → 自动落空。
            add_text(slide, left_i, band_y, inner_w, band_h, [(name, fsz, ink, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=0, tight=True,
                     name=_verbatim_name(p, name))
            # —— 注解：落在该箭头实体段正下方（与箭头中心对齐），字号自适应、绝不溢出 ——
            if has_cap and cap:
                body_cx = (left_i + right_i) // 2
                cw = max(int((segw - overlap) * 0.86), int(band_h * 0.6))   # 注解宽夹在"单段步进(segw-overlap)"内留缝，相邻注解绝不横向相撞
                cfsz = 12
                while cfsz > 9 and _lines_at(cap, cfsz, cw) * int(cfsz * 1.3 * _EMU_PER_PT) > cap_h:
                    cfsz -= 1
                add_text(slide, body_cx - cw // 2, cap_y, cw, cap_h,
                         [(cap, cfsz, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=0)

    def render_roadmap(slide, points, x, y, w, h):
        """里程碑路线图 / 横向时间轴（milestone roadmap）：一条横贯版心的轴线，3~6 个**菱形里程碑节点**等距排开，
        节点**上下交替**引出"年份(强调色大字) + 事件说明"的卡片（之字形错落、信息量大又不挤）——给"发展历程 / 大事记 /
        里程碑 / 成长之路 / 历史沿革"这类**编年体里程碑**内容（与竖向流程时间线"第一步 / 第二步"的步骤语义不同，更
        "时间轴上的关键事件"）。每条"年份：事件"自动拆成强调头 + 正文；无年份则整句作事件。菱形节点用内置 diamond
        形状（**本版式独有标记**、处处渲染一致）；创建异常优雅退化为只留卡片——绝不崩；年份 / 事件字号自适应、绝不
        溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        lane = w // n
        axis_y = y + h // 2
        node_d = min(int(lane * 0.18), int(h * 0.09), 360000)
        stem = int(h * 0.05)
        gap = int(h * 0.035)
        cxs = [x + lane * i + lane // 2 for i in range(n)]
        if n > 1:                                              # 轴线：细横条，铺在节点之下（节点盖住它）
            add_bar(slide, cxs[0], axis_y - 13000, cxs[-1] - cxs[0], 26000, ACCENT2)
        card_h = h // 2 - node_d // 2 - stem - gap
        card_w = lane - int(lane * 0.12)
        for i, p in enumerate(pts):
            ccx = cxs[i]
            up = (i % 2 == 0)                                  # 上下交替：偶数在上、奇数在下（之字形）
            st = p.get("stat")
            if st:
                head, body = st[0], st[1]                      # "年份｜事件"（带冒号时已被 _stat_split 拆成 年份+事件）
            else:
                head, body = _label_split(p.get("text", ""))
                if not head:
                    txt = p.get("text", "") or ""              # 无冒号时再试着剥一个"打头的年份"当强调头（2018年… / 2020 …）
                    ym = (re.match(r"^\s*((?:19|20)\d{2}\s*年)\s*[，,、:：\-—\s]*(.+)$", txt)
                          or re.match(r"^\s*((?:19|20)\d{2})\s*[，,、:：\-—\s]+(.+)$", txt))
                    if ym and ym.group(2).strip():
                        head, body = ym.group(1).strip(), ym.group(2).strip()
                    else:
                        head, body = "", txt                  # 真没年份＝整句作事件、无强调头
            cx0 = ccx - card_w // 2
            if up:
                cy0 = axis_y - node_d // 2 - stem - card_h
                stem_y0, stem_y1 = axis_y - node_d // 2 - stem, axis_y - node_d // 2
            else:
                cy0 = axis_y + node_d // 2 + stem
                stem_y0, stem_y1 = axis_y + node_d // 2, axis_y + node_d // 2 + stem
            add_bar(slide, ccx - 9000, stem_y0, 18000, stem_y1 - stem_y0, ACCENT2)  # 引线（细竖条）
            add_card_panel(slide, cx0, cy0, card_w, card_h, border=True, alpha=92, radius=0.08)
            pad = int(card_w * 0.08)
            iw = card_w - 2 * pad
            runs = []
            if head:
                hsz = 22
                while hsz > 14 and _lines_at(head, hsz, iw) > 1:
                    hsz -= 1
                runs.append((head, hsz, GOLD, True))
            head_h = int((hsz if head else 0) * 1.5 * _EMU_PER_PT)
            if body:
                avail = card_h - head_h - int(card_h * 0.22)
                bsz = SZ_BODY
                while bsz > 11 and _lines_at(body, bsz, iw) * int(bsz * 1.3 * _EMU_PER_PT) > avail:
                    bsz -= 1
                runs.append((body, bsz, (MUTED if LIGHT else CREAM), False))
            if not runs:
                runs = [("", SZ_BODY, CREAM, False)]
            add_text(slide, cx0 + pad, cy0 + int(card_h * 0.08), iw, card_h - int(card_h * 0.16), runs,
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=4)
            try:                                               # 菱形节点：强调色实底 + 浅描边，盖在轴线上
                dm = slide.shapes.add_shape(MSO_SHAPE.DIAMOND, Emu(ccx - node_d // 2), Emu(axis_y - node_d // 2), Emu(node_d), Emu(node_d))
                _shape_fill(dm, GOLD)
                dm.line.color.rgb = _hex("FFFFFF" if not LIGHT else "FFFFFF")
                dm.line.width = Pt(1.4)
                dm.shadow.inherit = False
            except Exception:  # noqa: BLE001 退化：节点画不出仍有卡片与引线，绝不崩
                pass

    def render_team(slide, members, x, y, w, h):
        """团队介绍 / 人物卡（people cards）：2~6 位成员一排排开，每位＝顶部圆形头像章（强调色实底 + 姓名首字
        单字徽标、墨色按底色亮度自动取）+ 姓名（大字加粗）+ 头衔（强调色）+ 一句简介（弱色、自动收字号）。给
        "核心团队 / 管理团队 / 创始团队 / 专家顾问 / 团队介绍"这类**人物名册**用——和宫格 / 双栏不同，强调"一人一卡、
        头像 + 姓名 + 头衔"的人物呈现。"姓名：头衔，简介"自动拆分（头衔取首句、其余作简介）。头像章用内置 oval
        （创建异常优雅退化为只留姓名卡，绝不崩）；姓名 / 头衔 / 简介字号自适应、绝不溢出；深浅主题都跟色。"""
        mems = [m for m in members if isinstance(m, dict)][:6]
        n = max(1, len(mems))
        gap = int(w * 0.035)
        card_w = (w - gap * (n - 1)) // n
        # 卡高按卡宽收一道纵横比（窄卡别拉成空荡高柱）：宽卡(2~3 人)仍顶满版心高、窄卡(5~6 人)收到 ~66% 并
        # 把整排卡**纵向居中**，上下留白对称——避免"内容浮在顶、底下一大截空"的失衡。
        card_h = min(h, max(int(h * 0.66), int(card_w * 1.7)))
        band_y = y + (h - card_h) // 2
        av_d = min(int(card_w * 0.46), int(card_h * 0.34))
        for i, m in enumerate(mems):
            cx0 = x + i * (card_w + gap)
            name, role, bio = _person_split(m.get("text", ""))   # 与门控同一拆分：姓名/头衔/简介口径一致
            if not name:                                          # 取不到"姓名+分隔"形态＝整条作姓名、无头衔
                name, role, bio = (m.get("text", "") or "").strip(), "", ""
            add_card_panel(slide, cx0, band_y, card_w, card_h, border=True, alpha=92, radius=0.07)
            # —— 头像章：强调色圆 + 姓名首字单字徽标（墨色按底色亮度自动取）——
            av_x = cx0 + (card_w - av_d) // 2
            av_y = band_y + int(card_h * 0.08)
            try:
                av = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(av_x), Emu(av_y), Emu(av_d), Emu(av_d))
                _shape_fill(av, GOLD)
                av.line.fill.background()
                av.shadow.inherit = False
            except Exception:  # noqa: BLE001 退化：头像画不出仍留姓名卡，绝不崩
                pass
            mono = (name.strip()[:1] if name.strip() else "·")
            mfsz = max(14, min(40, int(av_d / _EMU_PER_PT * 0.5)))
            add_text(slide, av_x, av_y, av_d, av_d, [(mono, mfsz, _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # —— 姓名（大字加粗）/ 头衔（强调色）/ 简介（弱色）：头像下方居中堆叠，逐项自适应 ——
            tx = cx0 + int(card_w * 0.08)
            tw = card_w - int(card_w * 0.16)
            ty = av_y + av_d + int(card_h * 0.05)
            th = max(int(card_h * 0.18), band_y + card_h - ty - int(card_h * 0.06))
            nsz = 19
            while nsz > 14 and _lines_at(name, nsz, tw) > 1:
                nsz -= 1
            runs = [(name, nsz, TEXT_LIGHT, True)]
            if role:
                rsz = 13
                while rsz > 11 and _lines_at(role, rsz, tw) > 1:
                    rsz -= 1
                runs.append((role, rsz, GOLD, True))
            if bio:
                bsz = 11
                while bsz > 9 and _lines_at(bio, bsz, tw) * int(bsz * 1.32 * _EMU_PER_PT) > th - int(th * 0.42):
                    bsz -= 1
                runs.append((bio, bsz, (MUTED if LIGHT else CREAM), False))
            add_text(slide, tx, ty, tw, th, runs,
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=6)

    def render_hex(slide, points, x, y, w, h):
        """六边形蜂巢（honeycomb）：3~6 个互锁的平顶六边形横向铺成一条蜂巢带——奇偶块上下错位半格、
        边缘相扣，鎏金/铜橙交替填充 + 居中标签(标题可带一行小注)。给"业务板块/功能模块/能力集群"
        这类"并列又彼此咬合"的内容（与网格的规整方阵、循环的环形流转语义错开，更"模块化/集群"）。
        六边形用内置 hexagon 预设绘制（跨渲染器稳）；按"横向铺得下"和"纵向放得下"双约束定块宽，
        蜂巢带再水平居中；绘制异常优雅退化（不画该块但绝不崩），标签字号自适应绝不溢出。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        # 平顶六边形：宽 hexw、高约 0.866*hexw；互锁带横向步距 0.75*hexw、奇块下移半格
        # 双约束：横向铺得下 w/(1+0.75*(n-1))，纵向放得下（带高=1.5*hexh≈1.299*hexw）≤ 0.73*h
        hexw = int(min(w / (1.0 + 0.75 * (n - 1)), 0.73 * h))
        hexh = int(hexw * 0.866)
        step = int(hexw * 0.75)
        band_w = hexw + step * (n - 1)
        band_h = hexh + hexh // 2
        x0 = x + (w - band_w) // 2
        y0 = y + (h - band_h) // 2
        for i, p in enumerate(pts):
            hx = x0 + i * step
            hy = y0 + (0 if i % 2 == 0 else hexh // 2)
            col = GOLD if i % 2 == 0 else ACCENT2
            try:
                hs = slide.shapes.add_shape(MSO_SHAPE.HEXAGON, Emu(hx), Emu(hy), Emu(hexw), Emu(hexh))
                _shape_fill(hs, col)
                hs.line.fill.background(); hs.shadow.inherit = False
            except Exception:
                pass
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            ink = _ink_for(col)
            tw = int(hexw * 0.66)
            tx = hx + (hexw - tw) // 2
            ty = hy + int(hexh * 0.20)
            th = int(hexh * 0.60)
            hsz = 18
            while hsz > 12 and _lines_at(head, hsz, tw) > 2:
                hsz -= 1
            runs = [(head, hsz, ink, True)]
            if body:
                bsz = 11
                while bsz > 9 and _lines_at(body, bsz, tw) > 2:
                    bsz -= 1
                runs.append((body, bsz, ink, False))
            # 无冒号时 head＝整条原文、runs 单段 → 盖出身供页内直改；有冒号时 head＝标签(半截) → _verbatim_name 落空不盖。
            add_text(slide, tx, ty, tw, th, runs,
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True, space_after=3,
                     name=_verbatim_name(p, head))

    def render_checklist(slide, points, x, y, w, h):
        """检查清单 / 实施清单（checklist）：每项一整行——左侧鎏金圆角勾选框(内嵌 ✓) + 右侧条目
        (标题加粗、可带一句说明)，自上而下整齐排列，像一张专业的核对 / 落实清单。给"检查清单 /
        实施清单 / 行动清单 / 验收清单 / 注意事项"这类**可逐条核对落实**的内容（与图标宫格的并列
        方块、时间线的先后步骤语义错开，更"逐条勾检"）。行卡用 roundRect、勾选框用 roundRect + ✓ 字形；
        条目字号自适应绝不溢出；整列纵向居中；勾选框创建异常优雅退化为只留条目（绝不崩）；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:7]
        n = max(1, len(pts))
        gap = int(h * 0.028)                                  # 行间细缝
        row_h = (h - gap * (n - 1)) // n
        row_h = min(row_h, int(h * 0.24))                     # 少项时别把行拉太高
        band_h = row_h * n + gap * (n - 1)
        y0 = y + (h - band_h) // 2                            # 整列纵向居中
        box = int(min(row_h * 0.46, w * 0.045))               # 勾选框边长
        for i, p in enumerate(pts):
            ry = y0 + i * (row_h + gap)
            add_card_panel(slide, x, ry, w, row_h, border=True, alpha=92, radius=0.10)
            bx = x + int(w * 0.022)
            by = ry + (row_h - box) // 2
            try:
                cb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(bx), Emu(by), Emu(box), Emu(box))
                cb.fill.solid(); cb.fill.fore_color.rgb = _hex(GOLD)
                cb.line.fill.background(); cb.shadow.inherit = False
                try:
                    cb.adjustments[0] = 0.28
                except Exception:
                    pass
            except Exception:
                pass
            cfsz = max(11, int(box / _EMU_PER_PT * 0.6))
            add_text(slide, bx, by, box, box, [("✓", cfsz, _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            tx = bx + box + int(w * 0.022)
            tw = x + w - tx - int(w * 0.03)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            hsz = 17
            while hsz > 13 and _lines_at(head, hsz, tw) > 1:
                hsz -= 1
            runs = [(head, hsz, TEXT_LIGHT, True)]
            if body:
                bsz = 12
                while bsz > 10 and _lines_at(body, bsz, tw) > 1:
                    bsz -= 1
                runs.append((body, bsz, (MUTED if LIGHT else CREAM), False))
            # 无冒号时 head＝整条原文、runs 单段 → 盖出身供页内直改；有冒号时 head＝条目标题(半截) → _verbatim_name 落空不盖。
            add_text(slide, tx, ry, tw, row_h, runs,
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=3,
                     name=_verbatim_name(p, head))

    def render_beforeafter(slide, points, x, y, w, h):
        """前后对比（before-after）：左右两个面板 ＋ 中间一支右向箭头——左"前"(沉静弱色头条)、右"后"(强调高亮
        头条)，一眼看出"改造 / 升级 / 优化"带来的转变与提升。给"改造前后 / 优化前后 / 升级前后 / 前后对比"这类
        内容——既支持恰好两段(1 前 + 1 后)，也支持多对多(#337：2 前 + 2 后…按「前 / 后」标签自动分组，左面板列
        全部"前"、右面板列全部"后"，每条一行带鎏金圆点)。每段"标签：说明"自动拆成面板头条(标签) + 正文(说明)，
        无冒号则用默认"改造前 / 改造后"当头、整段作正文；正文字号自适应绝不溢出；箭头创建异常优雅退化为只留两
        面板（绝不崩）；深浅主题都跟色。"""
        grouped = _beforeafter_split(points)   # #337：(before, after) 各为 [(head, body)…]，分不出则 None 走老两段路
        arrow_w = int(w * 0.11)
        pw = (w - arrow_w) // 2
        ph = int(h * 0.84)
        py = y + (h - ph) // 2
        hdr_h = int(ph * 0.18)
        defaults = ["改造前", "改造后"]
        if grouped:
            groups = list(grouped)             # [before_list, after_list]
            pts = None
        else:
            pts = [p for p in points if isinstance(p, dict)][:2]
            while len(pts) < 2:
                pts.append({"text": ""})
            groups = None
        for i in (0, 1):
            is_after = (i == 1)
            px = x if i == 0 else (x + pw + arrow_w)
            add_card_panel(slide, px, py, pw, ph, border=True,
                           alpha=(96 if is_after else 88), radius=0.06)
            if groups is not None:
                grp = groups[i]
                head = (grp[0][0].strip() if grp and grp[0][0] else defaults[i])
                body_lines = [(bb.strip() if bb else hh.strip()) for hh, bb in grp]  # 标签提到头条、正文逐条成行
            else:
                head, body = _label_split(pts[i].get("text", ""))
                if not head:
                    head, body = defaults[i], (pts[i].get("text", "") or "").strip()
                body_lines = [body]
            # 头条：左"前"用沉静色(背景高光/描边)、右"后"用强调色——一眼分出"由暗转亮 = 提升"
            hcol = GOLD if is_after else (CARD_BORDER if LIGHT else NAVY_HI)
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE,
                                            Emu(px), Emu(py), Emu(pw), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background(); hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.10
                except Exception:
                    pass
            except Exception:
                pass
            innerw = pw - int(pw * 0.16)
            hsz = 20
            while hsz > 14 and _lines_at(head, hsz, innerw) > 1:
                hsz -= 1
            add_text(slide, px, py, pw, hdr_h, [(head, hsz, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            innerx = px + int(pw * 0.08)
            ty = py + hdr_h + int(ph * 0.06)
            th = py + ph - ty - int(ph * 0.06)
            bcol = (MUTED if (LIGHT and not is_after) else CREAM)
            if len(body_lines) > 1:
                # 多条一组（多对多）：每条一行、鎏金圆点项目符号、左对齐；字号自适应到总高放得下，绝不溢出
                disp = ["• " + ln for ln in body_lines]
                bsz = SZ_BODY
                while bsz > 12 and sum(_lines_at(d, bsz, innerw) for d in disp) * int(bsz * 1.5 * _EMU_PER_PT) > th:
                    bsz -= 1
                add_text(slide, innerx, ty, innerw, th,
                         [(d, bsz, bcol, False) for d in disp],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=6)
            else:
                body = body_lines[0] if body_lines else ""
                bsz = SZ_BODY
                while bsz > 12 and _lines_at(body, bsz, innerw) * int(bsz * 1.5 * _EMU_PER_PT) > th:
                    bsz -= 1
                add_text(slide, innerx, ty, innerw, th,
                         [(body, bsz, bcol, False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=4)
        # 中间右向箭头（强调色）——指向"后"，示转变方向
        aw = int(arrow_w * 0.86)
        ah = int(ph * 0.28)
        ax = x + pw + (arrow_w - aw) // 2
        ay = y + (h - ah) // 2
        try:
            ar = slide.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Emu(ax), Emu(ay), Emu(aw), Emu(ah))
            ar.fill.solid(); ar.fill.fore_color.rgb = _hex(GOLD)
            ar.line.fill.background(); ar.shadow.inherit = False
        except Exception:
            pass

    def render_probsolve(slide, points, x, y, w, h):
        """痛点 → 解决方案配对（problem-solution）：2~5 行，每行＝左"痛点卡"(铜橙八角警示徽标 + 痛点) ＋ 中间
        一支带凹口的右向箭头(notchedRightArrow，示"破解 / 对应") ＋ 右"对策卡"(鎏金左强调条 + 方案)，整列
        纵向居中，像一张"问题—对策"映射表。给销售/方案叙事里"痛点与对策 / 问题与解决 / 挑战与应对"这类**逐条配对**
        的内容，比通用双栏更"对症下药"。每条用冒号拆"痛点：对策"（左＝痛点、右＝对策）；门控已保证每条都带冒号
        (成对)，故两侧都落得满、不留空格。八角徽标 / 箭头 / 强调条创建异常都优雅退化（绝不崩）；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        gap = int(h * 0.038)
        row_h = (h - gap * (n - 1)) // n
        row_h = min(row_h, int(h * 0.30))
        band_h = row_h * n + gap * (n - 1)
        y0 = y + (h - band_h) // 2
        conn_w = int(w * 0.075)
        colw = (w - conn_w) // 2
        badge = int(min(row_h * 0.46, colw * 0.12))
        for i, p in enumerate(pts):
            ry = y0 + i * (row_h + gap)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            # —— 左：痛点卡（铜橙八角"!"警示徽标 + 痛点文字）——
            add_card_panel(slide, x, ry, colw, row_h, border=True, alpha=88, radius=0.08)
            warn = ACCENT2
            bx = x + int(colw * 0.035)
            by = ry + (row_h - badge) // 2
            try:
                oc = slide.shapes.add_shape(MSO_SHAPE.OCTAGON, Emu(bx), Emu(by), Emu(badge), Emu(badge))
                oc.fill.solid(); oc.fill.fore_color.rgb = _hex(warn)
                oc.line.fill.background(); oc.shadow.inherit = False
            except Exception:
                pass
            ofsz = max(11, int(badge / _EMU_PER_PT * 0.6))
            add_text(slide, bx, by, badge, badge, [("!", ofsz, _ink_for(warn), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            ptx = bx + badge + int(colw * 0.04)
            ptw = x + colw - ptx - int(colw * 0.04)
            psz = 15
            while psz > 11 and _lines_at(head, psz, ptw) > 2:
                psz -= 1
            add_text(slide, ptx, ry, ptw, row_h, [(head, psz, TEXT_LIGHT, True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=3)
            # —— 中间：带凹口右向箭头（强调色），示"痛点 → 对策"——
            caw = int(conn_w * 0.8)
            cah = int(row_h * 0.34)
            cax = x + colw + (conn_w - caw) // 2
            cay = ry + (row_h - cah) // 2
            try:
                ca = slide.shapes.add_shape(MSO_SHAPE.NOTCHED_RIGHT_ARROW, Emu(cax), Emu(cay), Emu(caw), Emu(cah))
                ca.fill.solid(); ca.fill.fore_color.rgb = _hex(GOLD)
                ca.line.fill.background(); ca.shadow.inherit = False
            except Exception:
                pass
            # —— 右：对策卡（鎏金左强调条 + 方案文字）——
            sx = x + colw + conn_w
            add_card_panel(slide, sx, ry, colw, row_h, border=True, alpha=94, radius=0.08)
            acc_w = int(colw * 0.018)
            try:
                ac = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(sx), Emu(ry), Emu(acc_w), Emu(row_h))
                ac.fill.solid(); ac.fill.fore_color.rgb = _hex(GOLD)
                ac.line.fill.background(); ac.shadow.inherit = False
            except Exception:
                pass
            stx = sx + acc_w + int(colw * 0.05)
            stw = sx + colw - stx - int(colw * 0.05)
            ssz = 15
            while ssz > 11 and _lines_at(body, ssz, stw) > 2:
                ssz -= 1
            add_text(slide, stx, ry, stw, row_h, [(body, ssz, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=3)

    def render_testimonial(slide, points, x, y, w, h):
        """客户评价 / 证言墙（testimonials）：2~4 张并排的评价卡——每张左上角一枚**大号鎏金引号「**、中部客户原话、
        底部一行"— 署名"(可选)，像销售 / 品牌页里的"客户怎么说"。给"客户评价 / 用户反馈 / 客户证言 / 客户口碑"这类
        内容，比光秃宫格更有"真人背书"的可信感。每条用**结尾的破折号**拆"原话 —— 署名"（署名须短，无破折号则整条
        作原话、不强加署名）；原话字号自适应绝不溢出；引号创建走文本框、异常不影响其余（绝不崩）；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        gap = int(w * 0.03)
        cardw = (w - gap * (n - 1)) // n
        # —— 短评语时收紧卡高并整排居中（避免原话浮在大卡中间、上下大片空荡，用户 2026-06-25）：估最长一条
        #    评语的行高，按"引号区 + 原话 + 留白"定带高；min_frac=0.6 保住"拉引号"的舒展感、绝不收得太矮。
        _tw0 = cardw - int(cardw * 0.2)
        _qmax = 0
        for _p in pts:
            _raw0 = (_p.get("text", "") or "").strip()
            _qmax = max(_qmax, _lines_at(_raw0, 16, _tw0) * int(16 * 1.5 * _EMU_PER_PT))
        y, h = _center_band(y, h, int(_qmax * 2.4) + int(h * 0.2), min_frac=0.6)
        cardh = int(h * 0.86)
        cy = y + (h - cardh) // 2
        for i, p in enumerate(pts):
            cx = x + i * (cardw + gap)
            add_card_panel(slide, cx, cy, cardw, cardh, border=True, alpha=92, radius=0.07)
            raw = (p.get("text", "") or "").strip()
            attr = ""
            # 结尾破折号拆"原话 —— 署名"（只认中文长破折号 / 短横线，且署名要短，免把含连字符的原话误拆）
            mm = re.search(r"[—–－]{1,2}\s*([^—–－]+?)\s*$", raw)
            if mm and mm.start() > 0 and _disp_len(mm.group(1).strip()) <= 16:
                attr = mm.group(1).strip()
                quote = raw[:mm.start()].strip()
            else:
                quote = raw
            # 左上角大号鎏金引号「（证言墙独有视觉记号；引号字形落进文本框）
            add_text(slide, cx + int(cardw * 0.09), cy + int(cardh * 0.05),
                     int(cardw * 0.5), int(cardh * 0.24),
                     [("「", 48, GOLD, True)], anchor=MSO_ANCHOR.TOP, tight=True)
            # 客户原话（卡片主角）——纵向居中落在"引号下方 ~ 署名上方"的整段里，短评语也不留大片空当
            tx = cx + int(cardw * 0.1)
            tw = cardw - int(cardw * 0.2)
            ty = cy + int(cardh * 0.26)
            botres = int(cardh * (0.16 if attr else 0.06))
            th = (cy + cardh - botres) - ty
            qsz = 16
            while qsz > 11 and _lines_at(quote, qsz, tw) * int(qsz * 1.5 * _EMU_PER_PT) > th:
                qsz -= 1
            # 无「—— 署名」时 quote＝整条原文，盖出身供页内直改；拆出署名时 quote＝原话(半截·署名另框) → _verbatim_name 落空不盖。
            add_text(slide, tx, ty, tw, th, [(quote, qsz, TEXT_LIGHT, False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=4,
                     name=_verbatim_name(p, quote))
            # 底部署名（可选，鎏金、右对齐）
            if attr:
                ay = cy + cardh - int(cardh * 0.17)
                add_text(slide, tx, ay, tw, int(cardh * 0.12),
                         [("— " + attr, 12, GOLD, True)],
                         align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_trend(slide, points, x, y, w, h):
        """KPI 增长指标 / 业绩看板：一排"指标卡"——指标名 + 大数值 + 升/降箭头趋势条。
        涨＝鎏金↑、跌＝铜橙↓；趋势短语随方向着色。给经营/销售页"数字 + 涨跌"的看板感，比光秃数字卡多了趋势方向。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        gap = int(w * 0.028)
        cardw = (w - gap * (n - 1)) // n
        cardh = int(h * 0.82)
        cy = y + (h - cardh) // 2
        up_re = re.compile(r"增长|上升|提升|增加|提高|攀升|回升|↑|涨|增")
        dn_re = re.compile(r"下降|降低|减少|下滑|回落|缩减|下跌|↓|跌|降")
        for i, p in enumerate(pts):
            cx = x + i * (cardw + gap)
            add_card_panel(slide, cx, cy, cardw, cardh, border=True, alpha=92, radius=0.08)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = "", (p.get("text", "") or "").strip()
            # 拆"大数值 + 趋势短语"：首个分隔符前为大数值，其后为升降说明（兼容逗号/顿号/空格/括号分隔）。
            seg = re.split(r"[，,、；;（(\s]+", body.strip(), maxsplit=1)
            val = seg[0] if (seg and seg[0]) else body
            delta = seg[1].strip(" ）)，,、；;：:") if len(seg) > 1 else ""
            # 尾段只有真含"涨/跌"趋势词才算趋势短语；否则它是单位（如"亿元""家"）或附注——
            # 并回大数值（交 _num_unit_runs 拆成"大数字 + 小单位"），且不画升降箭头，
            # 免得把"3.6 亿元"按空格拆成"↑亿元"假趋势、大数字还丢了单位只剩"3.6"。
            if delta and not (up_re.search(delta) or dn_re.search(delta)):
                val, delta = body, ""
            scope = delta or body
            is_down = bool(dn_re.search(scope)) and not bool(up_re.search(scope))
            tcol = ACCENT2 if is_down else GOLD
            # 指标名（顶部，安静小字）
            if head:
                add_text(slide, cx + int(cardw * 0.08), cy + int(cardh * 0.08),
                         cardw - int(cardw * 0.16), int(cardh * 0.18),
                         [(head, 14, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 大数值（中部，鎏金，自适应卡宽一行放下不溢出）
            _tw_pt = (cardw - int(cardw * 0.16)) / _EMU_PER_PT
            vsz = int(min(40, max(16, (_tw_pt * 0.82 - 12) / max(1.0, _disp_len(val)))))
            add_text(slide, cx + int(cardw * 0.08), cy + int(cardh * 0.30),
                     cardw - int(cardw * 0.16), int(cardh * 0.36),
                     _num_unit_runs(val, vsz, GOLD), align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            # 趋势条（底部）：升/降箭头 + 涨跌说明，整组居中、颜色随方向（涨鎏金、跌铜橙）
            if delta:
                ar_h = int(cardh * 0.14)
                ar_w = int(cardh * 0.11)
                csz = 12
                dlen = _disp_len(delta)
                txt_w = int(dlen * csz * _EMU_PER_PT * 1.02) + int(cardw * 0.015)
                inner_gap = int(cardw * 0.025)
                maxg = cardw - int(cardw * 0.08)
                if ar_w + inner_gap + txt_w > maxg:
                    txt_w = max(int(cardw * 0.2), maxg - ar_w - inner_gap)
                group_w = ar_w + inner_gap + txt_w
                gx0 = cx + (cardw - group_w) // 2
                ay = cy + int(cardh * 0.74)
                try:
                    arsh = MSO_SHAPE.DOWN_ARROW if is_down else MSO_SHAPE.UP_ARROW
                    ar = slide.shapes.add_shape(arsh, Emu(gx0), Emu(ay), Emu(ar_w), Emu(ar_h))
                    ar.fill.solid(); ar.fill.fore_color.rgb = _hex(tcol)
                    ar.line.fill.background(); ar.shadow.inherit = False
                except Exception:
                    pass
                add_text(slide, gx0 + ar_w + inner_gap, ay - int(cardh * 0.015),
                         txt_w, ar_h + int(cardh * 0.03),
                         [(delta, csz, tcol, True)],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_faq(slide, points, x, y, w, h):
        """常见问答 / FAQ：2~5 张纵向堆叠的问答卡——每张＝上半「问」铭牌徽标(鎏金) + 问题(加粗) ，下半铜橙细强调条 + 解答
        (安静正文)。每条按首个问号拆"问题 / 解答"。给产品 / 销售页末尾的"常见问题"答疑，比光秃要点更像一问一答。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        gap = int(h * 0.04)
        card_h = (h - gap * (n - 1)) // n
        card_h = min(card_h, int(h * 0.32))
        band = card_h * n + gap * (n - 1)
        y0 = y + (h - band) // 2
        badge = int(min(card_h * 0.34, w * 0.05))
        for i, p in enumerate(pts):
            cy = y0 + i * (card_h + gap)
            add_card_panel(slide, x, cy, w, card_h, border=True, alpha=90, radius=0.08)
            text = (p.get("text", "") or "").strip()
            m = re.match(r"^(.*?[？?])\s*(.*)$", text, re.S)
            if m and m.group(2).strip():
                q, a = m.group(1).strip(), m.group(2).strip()
            else:
                q, a = text, ""
            qband = int(card_h * (0.48 if a else 0.92))
            # 「问」铭牌徽标（鎏金、深墨字）
            bx = x + int(w * 0.022)
            qby = cy + (qband - badge) // 2
            try:
                qb = slide.shapes.add_shape(MSO_SHAPE.PLAQUE, Emu(bx), Emu(qby), Emu(badge), Emu(badge))
                qb.fill.solid(); qb.fill.fore_color.rgb = _hex(GOLD)
                qb.line.fill.background(); qb.shadow.inherit = False
            except Exception:
                pass
            bsz = max(10, int(badge / _EMU_PER_PT * 0.5))
            add_text(slide, bx, qby, badge, badge, [("问", bsz, _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            # 问题（加粗、醒目）
            tx = bx + badge + int(w * 0.018)
            tw = x + w - tx - int(w * 0.03)
            qsz = 16
            while qsz > 11 and _lines_at(q, qsz, tw) > 2:
                qsz -= 1
            # 无问号(不拆问答)时 q＝整条原文，盖出身供页内直改；拆出「问？答」时 q＝问题(半截·答另框) → _verbatim_name 落空不盖。
            add_text(slide, tx, cy, tw, qband, [(q, qsz, TEXT_LIGHT, True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2,
                     name=_verbatim_name(p, q))
            if a:
                aby0 = cy + qband
                aband = card_h - qband
                # 解答侧：铜橙细强调条 + 安静正文
                acc_w = int(w * 0.006)
                acx = bx + (badge - acc_w) // 2
                try:
                    ac = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Emu(acx), Emu(aby0 + int(aband * 0.16)),
                                                Emu(acc_w), Emu(int(aband * 0.68)))
                    ac.fill.solid(); ac.fill.fore_color.rgb = _hex(ACCENT2)
                    ac.line.fill.background(); ac.shadow.inherit = False
                except Exception:
                    pass
                asz = 14
                while asz > 10 and _lines_at(a, asz, tw) > 3:
                    asz -= 1
                # 解答是主内容（不是次要注释），用正文色 CREAM(=pal.body) 而非更淡的 MUTED，浅色主题下也清晰可读。
                add_text(slide, tx, aby0, tw, aband, [(a, asz, CREAM, False)],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2)

    def render_awards(slide, points, x, y, w, h):
        """荣誉资质 / 获奖认证墙：2~5 张并排"奖章卡"——每张＝顶部一枚鎏金奖章(圆盘 + 五角星徽) + 中部奖项 / 资质名称
        (加粗) + 底部颁发机构 / 年份(安静小字·可选)。给企业 / 品牌页的"荣誉资质 / 获奖认证"，比光秃要点更有"权威背书"感。
        每条按冒号拆"奖项名：颁发方 / 年份"(无冒号则整条作奖项名·优雅降级·不留空)。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        gap = int(w * 0.03)
        cardw = (w - gap * (n - 1)) // n
        cardh = int(h * 0.86)
        cy = y + (h - cardh) // 2
        disc = int(min(cardw * 0.44, cardh * 0.34))
        for i, p in enumerate(pts):
            cx = x + i * (cardw + gap)
            add_card_panel(slide, cx, cy, cardw, cardh, border=True, alpha=92, radius=0.08)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            # 奖章：鎏金圆盘 + 居中五角星徽（星色按盘底亮度自动取墨）
            dx = cx + (cardw - disc) // 2
            dy = cy + int(cardh * 0.10)
            try:
                ds = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(dx), Emu(dy), Emu(disc), Emu(disc))
                ds.fill.solid(); ds.fill.fore_color.rgb = _hex(GOLD)
                ds.line.fill.background(); ds.shadow.inherit = False
            except Exception:
                pass
            star = int(disc * 0.62)
            sx = cx + (cardw - star) // 2
            sy = dy + (disc - star) // 2
            try:
                st = slide.shapes.add_shape(MSO_SHAPE.STAR_5_POINT, Emu(sx), Emu(sy), Emu(star), Emu(star))
                st.fill.solid(); st.fill.fore_color.rgb = _hex(_ink_for(GOLD))
                st.line.fill.background(); st.shadow.inherit = False
            except Exception:
                pass
            # 奖项 / 资质名称（加粗·醒目）
            tx = cx + int(cardw * 0.08)
            tw = cardw - int(cardw * 0.16)
            ny0 = dy + disc + int(cardh * 0.06)
            nh = int(cardh * (0.32 if body else 0.48))
            nsz = 16
            while nsz > 11 and _lines_at(head, nsz, tw) > 3:
                nsz -= 1
            # 无冒号时 head＝整条原文，盖出身供页内直改；「奖项名：颁发方」时 head＝奖项名(半截·颁发方另框) → _verbatim_name 落空不盖。
            add_text(slide, tx, ny0, tw, nh, [(head, nsz, TEXT_LIGHT, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=2,
                     name=_verbatim_name(p, head))
            # 颁发机构 / 年份（安静小字·可选·真次要信息用弱色）
            if body:
                add_text(slide, tx, ny0 + nh, tw, int(cardh * 0.18),
                         [(body, 12, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_funnel(slide, points, x, y, w, h, pyramid=False):
        """漏斗 / 金字塔版式：3~6 段梯形带竖向堆叠——漏斗从宽到窄(转化逐级收敛)、金字塔从窄到宽(层级逐级扩展)，
        相邻段边缘对齐、连成一条完整轮廓；每段一个鎏金/铜橙梯形 + 居中白色阶段名(可带数值/占比)。
        给"销售漏斗/转化路径"或"金字塔/层级结构"类内容（与时间线/阶梯的线性错开，更"收敛/层级"语义）。
        梯形用 freeform 精确绘制，绘制异常优雅退化为居中渐窄色条——绝不崩；阶段名落在梯形最窄处之内、字号自适应绝不溢出。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        gap = int(h * 0.022)                                   # 段间细缝
        band_h = (h - gap * (n - 1)) // n
        cx = x + w // 2
        w_wide = int(w * 0.98)                                 # 最宽边
        w_narrow = int(w * 0.30)                               # 漏斗底部最窄边
        apex = int(w * 0.14)                                   # 金字塔顶端留窄面（不收成尖点、好放文字、不失真）

        def width_at(frac):                                    # frac：0=顶、1=底
            if pyramid:
                return int(apex + (w_wide - apex) * frac)      # 顶窄底宽
            return int(w_wide + (w_narrow - w_wide) * frac)    # 顶宽底窄

        band_cols = [GOLD, ACCENT2]
        for i, p in enumerate(pts):
            by_i = y + i * (band_h + gap)
            top_w = max(width_at(i / n), int(w * 0.10))
            bot_w = max(width_at((i + 1) / n), int(w * 0.10))
            col = band_cols[i % 2]
            tlx, trx = cx - top_w // 2, cx + top_w // 2
            blx, brx = cx - bot_w // 2, cx + bot_w // 2
            try:                                               # 精确梯形（相邻段共边、连成漏斗/金字塔的连续轮廓）
                fb = slide.shapes.build_freeform(float(tlx), float(by_i), scale=1.0)
                fb.add_line_segments([(float(trx), float(by_i)),
                                      (float(brx), float(by_i + band_h)),
                                      (float(blx), float(by_i + band_h))], close=True)
                shp = fb.convert_to_shape()
                _shape_fill(shp, col)
                shp.line.color.rgb = _hex(col)
                shp.line.width = Pt(1.0)
                shp.shadow.inherit = False
            except Exception:                                  # noqa: BLE001 退化：居中色条（仍居中、仍渐窄，绝不崩）
                narrow = min(top_w, bot_w)
                bar = add_card_panel(slide, cx - narrow // 2, by_i, narrow, band_h, border=True, alpha=100, radius=0.04)
                _shape_fill(bar, col)
            # —— 段内文字：阶段名(白·粗) + 可选数值/占比(白)，落在梯形最窄处之内，字号自适应、绝不出血 ——
            st = p.get("stat")
            if st:
                num, stage = st[0], st[1]                      # _stat_split 已把数字放前、说明放后
            else:
                head, body = _label_split(p.get("text", ""))
                stage, num = (head, body) if head else ((p.get("text", "") or ""), "")  # 无冒号＝整句作阶段名、不重复
            # 文字可用宽＝梯形最窄边再内缩；关键：**floor(防过窄)也绝不超过"最窄边"本身**，否则顶/底行会戳出
            # 窄顶/窄底色带、文字飘到色带外的背景上。金字塔尖顶 top_w≈0.14w 处旧 floor 0.16w 比顶边还宽 →
            # 顶行溢出（实测文字框 0.134w > 顶边 0.118w，每侧戳出 ~0.008w）；漏斗最窄 0.30w 仍取 0.16w、原样不动。#340
            narrow = min(top_w, bot_w)
            inner_w = max(narrow - int(w * 0.05), min(int(w * 0.16), narrow - int(w * 0.02)))
            full = stage + (("  " + num) if num else "")
            fsz = SZ_BODY
            while fsz > 11:
                ln = _lines_at(full, fsz, inner_w)
                if ln <= 2 and ln * int(fsz * 1.32 * _EMU_PER_PT) <= band_h - int(h * 0.012):
                    break
                fsz -= 1
            parts = [(stage, fsz, "FFFFFF", True)]
            if num:
                parts.append(("  " + num, fsz, "FFFFFF", False))
            # 无冒号 / 无数值时 stage＝整条原文、单段 → 盖出身供页内直改；带数值或「阶段：占比」时 stage＝半截 → _verbatim_name 落空不盖。
            add_text(slide, cx - inner_w // 2, by_i, inner_w, band_h, [parts],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=0, tight=True,
                     name=_verbatim_name(p, stage))

    def _title_fade(slide, has_image=False):
        """顶部标题区压色：保证标题在背景配图上读得清——深色主题压深蓝(白标题)；
        **浅色主题有配图时压一层浅白**(深标题压在配图上也清楚)；浅色无配图(干净浅底)则跳过。
        关键——用**满高**渐隐（顶部~22% 渐隐到全透明、其下保持全透明），不在版心留半截矩形下边缘。"""
        if LIGHT:
            if has_image:  # 浅色 + 逐页配图：顶部浅白渐隐带，深色标题压在配图上也读得清
                # 标题竖向中心约在 0.12H：原先该处只压到 ~52% 白，遇到**深色照片**时深标题会发灰发糊
                # （cards_right 左侧露图只压 6%、row 版式图铺满顶部，都会让标题坐在深图上）。
                # 改为：标题带(0~0.16H)维持高白(92→76)，0.22H 起再快速渐隐到全透明(0.32H)——
                # 任何深图上深标题都清楚，又因单调渐隐、不在版心留可见硬边（用户"绝不溢出/糊一团"）。
                add_fade(slide, 0, 0, W, H,
                         [(0.0, "FFFFFF", 92), (0.14, "FFFFFF", 76), (0.22, "FFFFFF", 36),
                          (0.32, "FFFFFF", 0), (1.0, "FFFFFF", 0)], 90)
            return  # 浅色无配图：干净浅底 + 深标题，压暗反而糊一团，跳过
        add_fade(slide, 0, 0, W, H,
                 [(0.0, NAVY, 82), (0.10, NAVY, 42), (0.22, NAVY, 0), (1.0, NAVY, 0)], 90)

    def render_grid(slide, points, x, y, w, h, cols, start=1):
        """**图标宫格**（参照母版最常用版式）：2 列 × N 行，每格＝半透卡 + 语义图标 + 要点文字。
        4 条→2×2、6 条→2×3，短要点并列时最显"设计感"，与竖排/横排错开。"""
        import math as _m
        n = max(1, len(points))
        rows = _m.ceil(n / cols)
        gx = int(w * 0.028)
        gy = int(h * 0.055)
        cw = (w - gx * (cols - 1)) // cols
        chh = (h - gy * (rows - 1)) // rows
        # 全是短标签（每条≤8 显示字）时走"图标居中在上、文字居中在下"的均衡卡片——避免短词在宽格里贴着左边、
        # 右侧大片空荡（用户 D：留白要专业匀称）；只要有较长要点就维持"图标贴左、文字靠右"（保住长文不溢出的护栏）。
        centered = all(_disp_len(p.get("text", "")) <= 8 for p in points)
        for i, p in enumerate(points):
            r, c = divmod(i, cols)
            # 末行单元不足 cols 时整行居中（落单格不偏左留大空，如 5 条＝2/2/1 时第 5 格居中）
            in_row = cols if r < rows - 1 else (n - cols * (rows - 1))
            x_off = (cols - in_row) * (cw + gx) // 2
            cx = x + x_off + c * (cw + gx)
            cy = y + r * (chh + gy)
            strong = bool(p.get("strong"))
            add_card_panel(slide, cx, cy, cw, chh, border=True, alpha=90, radius=0.10)
            pad = int(cw * 0.05)
            if centered:  # 图标居中在上 + 文字居中在下，整组在格内垂直居中
                d = min(int(chh * 0.40), 480000)
                gap = int(chh * 0.08)
                gh = d + gap + int(SZ_BODY * 1.4 * _EMU_PER_PT)
                gy0 = cy + max(int(chh * 0.08), (chh - gh) // 2)
                add_icon_badge(slide, cx + (cw - d) // 2, gy0, d, _icon_of(p, i), filled=strong)
                ty = gy0 + d + gap
                add_text(
                    slide, cx + pad, ty, cw - 2 * pad, cy + chh - ty - int(chh * 0.04),
                    [_md_line(p["text"], SZ_BODY, (GOLD if strong else CREAM), strong)],
                    align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=0,
                    name=_bullet_provenance_name(p),  # 宫格整条原文一个框 → 盖出身供页内直改（同一逻辑只留一处）
                )
            else:  # 图标贴左 + 文字靠右、垂直居中
                d = min(int(chh * 0.52), 560000)
                add_icon_badge(slide, cx + pad, cy + (chh - d) // 2, d, _icon_of(p, i), filled=strong)
                tx = cx + pad + d + int(cw * 0.045)
                tw = cx + cw - tx - pad
                # 长要点（窄宫格，尤其 3 列卡片墙）自动缩字号，绝不溢出/压出格外——与双栏/时间线同一护栏。
                gfsz = SZ_BODY
                while gfsz > 12 and _lines_at(p["text"], gfsz, tw) * int(gfsz * 1.35 * _EMU_PER_PT) > chh - int(chh * 0.10):
                    gfsz -= 1
                add_text(
                    slide, tx, cy, tw, chh,
                    [_md_line(p["text"], gfsz, (GOLD if strong else CREAM), strong)],
                    anchor=MSO_ANCHOR.MIDDLE, space_after=0,
                    name=_bullet_provenance_name(p),  # 宫格整条原文一个框 → 盖出身供页内直改（同一逻辑只留一处）
                )

    def render_stats(slide, items, x, y, w, h, cols=3):
        """**数字卡片**网格：大数值(强调色) + 说明标签，2~3 列——参照品牌 PPT 的"关键数据"页（如 2003｜公司创立、20+年｜专注测温）。"""
        import math as _m

        n = max(1, len(items))
        rows = _m.ceil(n / cols)
        gx = int(w * 0.025)
        gy = int(h * 0.06)
        cw = (w - gx * (cols - 1)) // cols
        chh = (h - gy * (rows - 1)) // rows
        for i, (val, label) in enumerate(items):
            r, c = divmod(i, cols)
            # 末行单元不足 cols 时整行居中（落单数字卡不偏左留大空，如 3 张＝2/1 时第 3 张居中）
            in_row = cols if r < rows - 1 else (n - cols * (rows - 1))
            x_off = (cols - in_row) * (cw + gx) // 2
            cx = x + x_off + c * (cw + gx)
            cy = y + r * (chh + gy)
            add_card_panel(slide, cx, cy, cw, chh, border=True, alpha=90, radius=0.08)
            # 数值字号：既看长度、也看**卡片宽度**——窄卡（如复合版式右栏）上长值（如"国网·南网"）自动缩小，
            # 一行放下、不溢出、不压住下方标签（用户 2026-06-11 复合版式渲染发现的溢出）。
            _tw_pt = (cw - int(cw * 0.14)) / _EMU_PER_PT  # 卡片文字框宽(pt)
            # 数值字号自适应卡宽，保证整值**一行放下不换行**（窄卡如复合版式右栏上的"国网·南网"也不溢出/压标签）。
            # 留足余量：可用宽按 0.82 折算再扣 14pt 内边距，兼容渲染器 CJK 字宽略宽于 1em 的情况。
            vsz = int(min(34, max(14, (_tw_pt * 0.82 - 14) / max(1.0, _disp_len(val)))))
            add_text(
                slide, cx + int(cw * 0.07), cy + int(chh * 0.12), cw - int(cw * 0.14), int(chh * 0.48),
                _num_unit_runs(val, vsz, GOLD), align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
            )
            add_text(
                slide, cx + int(cw * 0.07), cy + int(chh * 0.60), cw - int(cw * 0.14), int(chh * 0.32),
                [(label, 13, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP,
            )

    def render_bars(slide, items, x, y, w, h):
        """**对比条形图**：每行＝标签 + 比例条（按最大值归一） + 数值。参照品牌 PPT 的"液体式 vs 气体式"对比。"""
        n = max(1, len(items))
        maxv = max((abs(v) for _, v, _ in items), default=1.0) or 1.0
        gap = int(h * 0.045)
        rowh = (h - gap * (n - 1)) // n
        barh = min(int(rowh * 0.5), 420000)
        label_w = int(w * 0.22)
        track_x = x + label_w
        track_w = int(w * 0.60)
        for i, (label, val, disp) in enumerate(items):
            ry = y + i * (rowh + gap)
            by0 = ry + (rowh - barh) // 2
            add_text(
                slide, x, ry, label_w - int(w * 0.02), rowh,
                [(label, SZ_BODY, TEXT_LIGHT, False)], anchor=MSO_ANCHOR.MIDDLE,
            )
            tr = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(track_w), Emu(barh))
            tr.fill.solid()
            tr.fill.fore_color.rgb = _hex(CARD_BORDER if LIGHT else NAVY_HI)
            tr.line.fill.background()
            tr.shadow.inherit = False
            try:
                tr.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            # 小值也给一个**可读的最小条长**（约 7% 轨道≈0.5寸）：量级悬殊时小值不再缩成看不见的细丝；
            # 真实数值由条尾标签如实标出，准确度不丢（用户 2026-06-15 真件"785 vs 12000"建议）。
            bl = max(int(track_w * 0.07), int(track_w * (abs(val) / maxv)))
            bar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(bl), Emu(barh))
            bar.fill.solid()
            bar.fill.fore_color.rgb = _hex(GOLD)
            bar.line.fill.background()
            bar.shadow.inherit = False
            try:
                bar.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            add_text(
                slide, track_x + bl + int(w * 0.012), ry, int(w * 0.16), rowh,
                _num_unit_runs(disp, SZ_BODY, GOLD), anchor=MSO_ANCHOR.MIDDLE,
            )

    def render_composite(slide, paras, stats, x, y, w, h):
        """**复合版式**：左侧正文段落 + 右侧数字卡网格——参照参考品牌 PPT 的"关于"页，一页同时容纳叙述与关键数据，省页又丰富。"""
        left_w = int(w * 0.50)
        gap = int(w * 0.04)
        right_x = x + left_w + gap
        right_w = w - left_w - gap
        runs = [(p.get("text", ""), SZ_BODY, CREAM, False) for p in paras]
        # 左侧正文**垂直居中**：与右侧铺满版心的数字卡块上下对齐、更平衡（短正文不再吊在左上、左下空一大块）。
        add_text(slide, x, y, left_w, h, runs, anchor=MSO_ANCHOR.MIDDLE, space_after=14)
        render_stats(slide, stats, right_x, y, right_w, h, cols=2)

    def render_table(slide, rows, x, y, w, h):
        """**原生可编辑表格**（F1-1 原生路线增强）：表头强调色 + 正文隔行底纹，列宽按各列最长文本自适应、字号随列数自适应。
        用 python-pptx 原生表格（GraphicFrame），在 PowerPoint 里可直接改字改值——与"确定性、可编辑"底座一致。
        配色全跟随当前主题（表头＝accent，正文隔行＝card/bg 两档，每套主题这两色都有对比；文字＝body/白）。"""
        nrows = len(rows)
        ncols = max((len(r) for r in rows), default=1)
        rows = [list(r) + [""] * (ncols - len(r)) for r in rows]  # 双保险补齐参差行
        gframe = slide.shapes.add_table(nrows, ncols, Emu(x), Emu(y), Emu(w), Emu(h))
        tbl = gframe.table
        # 关掉模板默认首行/末行/首列/末列高亮与隔行——自己控配色，免 Office 默认蓝白主题串味。
        for _flag in ("first_row", "last_row", "first_col", "last_col", "horz_banding", "vert_banding"):
            try:
                setattr(tbl, _flag, False)
            except Exception:  # noqa: BLE001 个别版本无某属性
                pass
        # 列宽：按各列最长**显示字数**分配（夹在合理区间防极端），归一化到总宽 w（误差摊到末列）。
        col_len = [max((_disp_len(rows[r][c]) for r in range(nrows)), default=1.0) for c in range(ncols)]
        col_len = [max(2.0, min(v, 28.0)) for v in col_len]
        tot = sum(col_len) or 1.0
        widths = [max(int(w * 0.09), int(w * cl / tot)) for cl in col_len]
        widths[-1] += w - sum(widths)
        for c in range(ncols):
            tbl.columns[c].width = Emu(max(360000, widths[c]))
        rh = max(360000, h // nrows)
        for r in range(nrows):
            tbl.rows[r].height = Emu(rh)
        fsz = 14 if ncols <= 4 else (12 if ncols <= 6 else 11)
        for r in range(nrows):
            is_head = (r == 0)
            for c in range(ncols):
                cell = tbl.cell(r, c)
                cell.vertical_anchor = MSO_ANCHOR.MIDDLE
                cell.margin_left = Emu(max(40000, int(widths[c] * 0.06)))
                cell.margin_right = Emu(max(30000, int(widths[c] * 0.04)))
                cell.margin_top = Emu(18000)
                cell.margin_bottom = Emu(18000)
                cell.fill.solid()
                # 表头＝accent；正文首行起隔行：奇数行 card（亮/白卡）、偶数行 bg（页底），每套主题两色都对比。
                cell.fill.fore_color.rgb = _hex(GOLD if is_head else (CARD_FILL if (r % 2 == 1) else NAVY))
                tf = cell.text_frame
                tf.word_wrap = True
                para = tf.paragraphs[0]
                para.alignment = PP_ALIGN.CENTER  # 全列居中（含首列）——与表头、其余各列一致，视觉更整齐（用户 2026-07-13：首列也要居中）
                run = para.add_run()
                run.text = str(rows[r][c])
                run.font.size = Pt(fsz)
                # 用户 2026-07-03 表格宋体 bug 正根：原先只 run.font.name=雅黑 Light——python-pptx 只写
                # a:latin（西文通道），中文字形走 a:ea（东亚通道），没设就回落模板主题默认＝宋体。
                # 改用 _set_font 三通道（latin/ea/cs）与正文同一口径。
                _set_font(run)
                run.font.bold = bool(is_head)
                run.font.color.rgb = _hex("FFFFFF" if is_head else CREAM)
        return gframe

    def render_chart(slide, spec, x, y, w, h):
        """**原生可编辑图表**（F1-1 原生路线增强）：柱/条/折线/饼/圆环/面积/雷达/堆积，配色全跟随当前主题，PowerPoint 里可直接改数据/改色。
        用 python-pptx 原生图表（GraphicFrame）——与"确定性、可编辑"底座一致；样式 API 个别版本有差异，逐项 try 包住、失配不崩。"""
        ctype = spec.get("type", "column")

        # 图表的分类标签 / 系列名常来自模型或抓取来的数据，可能夹带 XML 非法控制符（如 \x07 \x1f）。
        # 这些字符一旦进了图表 OOXML，python-pptx 序列化时会抛 XMLSyntaxError「PCDATA invalid Char」——
        # 轻则整张图被丢、组合图悄悄退化掉折线序列（丢产出），重则整份 PPT 生成崩。故在入口统一剔除
        # （与正文 run / docx / pdf 的 _PPT_CTRL 同一字符范围、四引擎一致），数值不动、绝不产出打不开的文件。
        def _cc(v):
            return _PPT_CTRL.sub("", v) if isinstance(v, str) else v

        cats = [_cc(c) for c in (spec.get("cats") or [])]
        _raw_series = spec.get("series") or []
        series = []
        for _it in _raw_series:
            try:
                _nm, _vs = _it            # 约定每项是 (系列名, 数值序列)
            except Exception:  # noqa: BLE001 结构异常的项原样留着，交给下方原有逻辑兜底（行为不变）
                series.append(_it)
                continue
            series.append((_cc(_nm), _vs))
        # —— 柱+线双轴组合图（combo）：最后一组画成折线挂右轴、其余画成柱挂左轴（「营收柱＋增长率线」最常见）——
        # python-pptx 无组合图高阶接口 → 靠 _graft_combo_line 做 OOXML 手术；任一环节失败即拆掉半成品、
        # 落到下方「全系列簇状柱」通用路径（combo 不在 xlt 里 → 默认簇状柱、含全部系列），数据不丢、绝不崩。
        if ctype == "combo" and len(series) >= 2:
            _pal = _chart_series_colors([GOLD, ACCENT2, CHART_NEUTRAL, CARD_BORDER, COPPER], max(1, len(series)))
            _gf = None
            try:
                col_series = series[:-1]
                line_name, line_vals = series[-1]
                _cdc = CategoryChartData()
                _cdc.categories = cats
                for _nm, _vs in col_series:
                    _cdc.add_series(str(_nm), tuple(float(v) for v in _vs))
                _gf = slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Emu(x), Emu(y), Emu(w), Emu(h), _cdc)
                cc = _gf.chart
                _set_font_obj(cc.font)  # 三通道（含 a:ea）——图表中文别回落宋体
                cc.font.size = Pt(12)
                try:
                    cc.font.color.rgb = _hex(CREAM)
                except Exception:  # noqa: BLE001
                    pass
                if spec.get("title"):
                    cc.has_title = True
                    cc.chart_title.text_frame.text = str(spec["title"])
                    _tr = cc.chart_title.text_frame.paragraphs[0].runs
                    if _tr:
                        _tr[0].font.size = Pt(15)
                        _tr[0].font.bold = True
                        _set_font(_tr[0])
                        try:
                            _tr[0].font.color.rgb = _hex(TEXT_LIGHT)
                        except Exception:  # noqa: BLE001
                            pass
                else:
                    cc.has_title = False
                cc.has_legend = True  # 组合图至少柱+线两个具名系列 → 出底部图例
                cc.legend.position = XL_LEGEND_POSITION.BOTTOM
                cc.legend.include_in_layout = False
                cc.legend.font.size = Pt(11)
                _set_font_obj(cc.legend.font)
                try:
                    cc.legend.font.color.rgb = _hex(CREAM)
                except Exception:  # noqa: BLE001
                    pass
                for _i, _ser in enumerate(cc.series):  # 柱体上主题色
                    _ser.format.fill.solid()
                    _ser.format.fill.fore_color.rgb = _hex(_pal[_i % len(_pal)])
                    _ser.format.line.fill.background()
                try:  # 类别轴
                    _cax = cc.category_axis
                    _cax.tick_labels.font.size = Pt(11)
                    _set_font_obj(_cax.tick_labels.font)
                    _cax.tick_labels.font.color.rgb = _hex(CREAM)
                    _cax.format.line.color.rgb = _hex(CARD_BORDER)
                    _cax.has_major_gridlines = False
                except Exception:  # noqa: BLE001
                    pass
                try:  # 左侧主数值轴（柱）+ 淡网格
                    _vax = cc.value_axis
                    _vax.tick_labels.font.size = Pt(11)
                    _set_font_obj(_vax.tick_labels.font)
                    _vax.tick_labels.font.color.rgb = _hex(MUTED)
                    _vax.has_major_gridlines = True
                    _vax.major_gridlines.format.line.color.rgb = _hex(CARD_BORDER)
                    _vax.major_gridlines.format.line.width = Pt(0.5)
                    _vax.format.line.fill.background()
                except Exception:  # noqa: BLE001
                    pass
                _line_hex = _pal[len(col_series) % len(_pal)]  # 折线用柱体之后的下一主题色（与柱拉开）
                _nf = _combo_num_format(line_vals)
                _ok = _graft_combo_line(cc, line_name, [float(v) for v in line_vals], cats,
                                        _line_hex, CREAM, _line_hex, _ACTIVE_FONT, _nf)  # 当前字体（含品牌）而非写死默认
                if not _ok:
                    raise RuntimeError("combo graft failed")
                return _gf
            except Exception:  # noqa: BLE001 — 失败即拆半成品、退回下方通用簇状柱（全系列、不丢数据）
                if _gf is not None:
                    try:
                        _gf._element.getparent().remove(_gf._element)
                    except Exception:  # noqa: BLE001
                        pass
        cd = CategoryChartData()
        cd.categories = cats
        for nm, vals in series:
            cd.add_series(str(nm), tuple(float(v) for v in vals))
        xlt = {
            "column": XL_CHART_TYPE.COLUMN_CLUSTERED,
            "bar": XL_CHART_TYPE.BAR_CLUSTERED,
            "line": XL_CHART_TYPE.LINE_MARKERS,
            "pie": XL_CHART_TYPE.PIE,
            "doughnut": XL_CHART_TYPE.DOUGHNUT,
            "area": XL_CHART_TYPE.AREA,
            "stacked_area": XL_CHART_TYPE.AREA_STACKED,
            "stacked_area_100": XL_CHART_TYPE.AREA_STACKED_100,
            "radar": XL_CHART_TYPE.RADAR_MARKERS,
            "stacked_column": XL_CHART_TYPE.COLUMN_STACKED,
            "stacked_bar": XL_CHART_TYPE.BAR_STACKED,
            "stacked_column_100": XL_CHART_TYPE.COLUMN_STACKED_100,
        }.get(ctype, XL_CHART_TYPE.COLUMN_CLUSTERED)
        gframe = slide.shapes.add_chart(xlt, Emu(x), Emu(y), Emu(w), Emu(h), cd)
        chart = gframe.chart
        _set_font_obj(chart.font)  # 三通道（含 a:ea）——图表中文别回落宋体
        chart.font.size = Pt(12)
        try:
            chart.font.color.rgb = _hex(CREAM)
        except Exception:  # noqa: BLE001
            pass
        # 图表标题（有就显示、跟主题标题色）
        if spec.get("title"):
            chart.has_title = True
            chart.chart_title.text_frame.text = str(spec["title"])
            _trs = chart.chart_title.text_frame.paragraphs[0].runs
            if _trs:
                _trs[0].font.size = Pt(15)
                _trs[0].font.bold = True
                _set_font(_trs[0])
                try:
                    _trs[0].font.color.rgb = _hex(TEXT_LIGHT)
                except Exception:  # noqa: BLE001
                    pass
        else:
            chart.has_title = False
        # 图例：仅多系列才显示（单系列柱/条无需图例），放底部、不占绘图区。
        # 饼图/圆环图改为「切片上直接标类别名＋百分比」自解释（见下方标签块），故不再单独占一行图例。
        multi = len(series) > 1
        chart.has_legend = multi
        if multi:
            chart.legend.position = XL_LEGEND_POSITION.BOTTOM
            chart.legend.include_in_layout = False
            chart.legend.font.size = Pt(11)
            _set_font_obj(chart.legend.font)
            try:
                chart.legend.font.color.rgb = _hex(CREAM)
            except Exception:  # noqa: BLE001
                pass
        # 主题色循环：前两色＝强调/次强调（双系列柱线最常见、对比最强）；第三色用 CHART_NEUTRAL 中性灰而非 CARD_BORDER，
        # 因多数主题 card_border 与 accent 同色系（金对金），3+ 系列/饼图切片会撞色——中性灰更拉得开。
        # （不用 MUTED：深色主题的 MUTED 已随「深底文字纯白」改成 FFFFFF，做切片色会让白标签看不见——文字色与装饰色解耦。）
        # _chart_series_colors 会先去重再按需补足：深色主题 card_border==accent、accent2==copper 撞色被去掉，饼图
        # 4+ 片/多系列时自动派生同族明暗变体补足，绝不再出现「第 4 片＝第 1 片」两片同金糊一团（用户 2026-07-13 体检）。
        _need = len(cats) if ctype in ("pie", "doughnut") else max(1, len(series))
        palette = _chart_series_colors([GOLD, ACCENT2, CHART_NEUTRAL, CARD_BORDER, COPPER], _need)
        if ctype in ("pie", "doughnut"):  # 饼图/圆环图同属「构成占比」家族：逐切片上色 + 百分比标签
            plot = chart.plots[0]
            plot.has_data_labels = True
            dl = plot.data_labels
            try:
                dl.show_category_name = True  # 切片上直接写类别名，无需对照图例认色
                dl.show_percentage = True
                dl.show_value = False
                dl.number_format = "0%"
                dl.number_format_is_linked = False
            except Exception:  # noqa: BLE001
                pass
            dl.font.size = Pt(11)
            _set_font_obj(dl.font)
            try:
                # 图表级默认标签色＝TEXT_LIGHT（深底白 / 浅底深）：在线编辑器预览按这一色回读 dlblColor 重绘；
                # 导出成品里被下方**逐片墨色**逐一覆盖（每片压自己那片上都读得清）。两级并存：预览保真 + 导出逐片可读。
                dl.font.color.rgb = _hex(TEXT_LIGHT)
            except Exception:  # noqa: BLE001
                pass
            try:
                # 标签居中压在切片上（饼图/圆环图 PowerPoint 都支持 CENTER）→ 每片标签色按「该片自己的填充」定，
                # 而非全体统一一色：统一色必然在某些切片上撞明度（白字压浅灰片 / 深字压深色片）。
                dl.position = XL_LABEL_POSITION.CENTER
            except Exception:  # noqa: BLE001
                pass
            for idx, pt in enumerate(chart.series[0].points):
                _slice_hex = palette[idx % len(palette)]
                pt.format.fill.solid()
                pt.format.fill.fore_color.rgb = _hex(_slice_hex)
                try:
                    pt.format.line.color.rgb = _hex(NAVY)
                    pt.format.line.width = Pt(1.2)
                except Exception:  # noqa: BLE001
                    pass
                try:  # 标签色随该片填充定明暗：暗片翻白墨、亮片用深墨——绝不再「白字压浅灰片 / 深字压深色片」。
                    _dlf = pt.data_label.font   # 复用 _ink_for（与全片"色块上的字"同一套判读逻辑）。此前所有切片统一 TEXT_LIGHT，
                    _dlf.size = Pt(11)          # 深浅主题共 44 处主题×片数标签读不清（用户 2026-07-13 图表体检）。
                    _set_font_obj(_dlf)
                    _dlf.color.rgb = _hex(_ink_for(_slice_hex))
                except Exception:  # noqa: BLE001
                    pass
        else:
            for sidx2, ser in enumerate(chart.series):
                col = _hex(palette[sidx2 % len(palette)])
                if ctype in ("line", "radar"):  # 折线/雷达：用描边色+顶点标记勾轮廓（雷达图各系列一圈多边形，描边对比最清楚）
                    ser.format.line.color.rgb = col
                    ser.format.line.width = Pt(2.5)
                    try:
                        ser.marker.format.fill.solid()
                        ser.marker.format.fill.fore_color.rgb = col
                        ser.marker.format.line.color.rgb = col
                    except Exception:  # noqa: BLE001
                        pass
                else:
                    ser.format.fill.solid()
                    ser.format.fill.fore_color.rgb = col
                    ser.format.line.fill.background()
            if len(series) == 1 and ctype in ("column", "bar"):  # 单系列柱/条：直接标数值，更直观
                plot = chart.plots[0]
                plot.has_data_labels = True
                plot.data_labels.font.size = Pt(11)
                _set_font_obj(plot.data_labels.font)
                try:
                    plot.data_labels.font.color.rgb = _hex(CREAM)
                    plot.data_labels.position = XL_LABEL_POSITION.OUTSIDE_END
                except Exception:  # noqa: BLE001
                    pass
            try:  # 类别轴（饼图无轴 → try 包住）
                cax = chart.category_axis
                cax.tick_labels.font.size = Pt(11)
                _set_font_obj(cax.tick_labels.font)
                cax.tick_labels.font.color.rgb = _hex(CREAM)
                cax.format.line.color.rgb = _hex(CARD_BORDER)
                cax.has_major_gridlines = (ctype == "radar")  # 雷达图：保留放射状轴线(蛛网骨架)；其余图表关掉竖向网格更干净
            except Exception:  # noqa: BLE001
                pass
            try:  # 数值轴 + 淡网格线
                vax = chart.value_axis
                vax.tick_labels.font.size = Pt(11)
                _set_font_obj(vax.tick_labels.font)
                vax.tick_labels.font.color.rgb = _hex(MUTED)
                if ctype in ("stacked_column_100", "stacked_area_100"):  # 百分比堆积：刻度按 0%~100% 显示，一眼看占比结构
                    vax.tick_labels.number_format = "0%"
                    vax.tick_labels.number_format_is_linked = False
                vax.has_major_gridlines = True
                vax.major_gridlines.format.line.color.rgb = _hex(CARD_BORDER)
                vax.major_gridlines.format.line.width = Pt(0.5)
                vax.format.line.fill.background()
                # 钉死数值轴刻度（min/max/步长）：让 soffice/PowerPoint/WPS/在线预览四方刻度完全一致——
                # 引擎不再放任各渲染器 auto-scale 出各自不同的轴（那是「预览与导出对不上」的根因）。§5g 从根上修。
                try:
                    _stk = ctype in ("stacked_column", "stacked_bar", "stacked_area",
                                     "stacked_column_100", "stacked_area_100")
                    if ctype in ("stacked_column_100", "stacked_area_100"):  # 百分比堆积：轴恒 0%~100%
                        _amin, _amax, _astep = 0.0, 1.0, 0.2
                    else:
                        _av = []
                        if _stk and cats:  # 普通堆积：轴顶＝各类别「系列之和」的最大者
                            for _ci in range(len(cats)):
                                _cs = 0.0
                                for _nm2, _vs2 in series:
                                    if _ci < len(_vs2):
                                        _cs += float(_vs2[_ci])
                                _av.append(_cs)
                        else:  # 簇状/折线/面积/雷达：轴按全体数值取好看刻度
                            for _nm2, _vs2 in series:
                                for _v2 in _vs2:
                                    _av.append(float(_v2))
                        _amin, _amax, _astep = _nice_axis(min(_av), max(_av)) if _av else (0.0, 0.0, 0.0)
                    if _astep > 0 and _amax > _amin:
                        vax.minimum_scale = _amin
                        vax.maximum_scale = _amax
                        vax.major_unit = _astep
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
        return gframe

    def _pt_text_lines(p, tw, th, *, one_color=CREAM, head_color=TEXT_LIGHT, body_color=MUTED,
                       accent=GOLD, sz_one=SZ_BODY, sz_head=SZ_BODY + 1, sz_body=SZ_BODY - 1,
                       min_sz=11, provenance=True):
        """把一条要点排成 1~2 行 add_text 内容 + 出身记号——50 种扩充版式共用，杜绝重复、口径统一（§改一处先摸全链）。
        有「标签：说明」→ 两行（标签强调/说明次色）；无冒号→整条一行（可盖出身供页内直改）。字号在给定框内自适应缩放绝不溢出。
        返回 (lines, name)：lines 直接喂 add_text 的 runs；name＝出身盖章（无冒号整条时才有，拆过/半截时为 None，绝不误盖）。"""
        strong = bool(p.get("strong")) if isinstance(p, dict) else False
        txt = (p.get("text", "") if isinstance(p, dict) else str(p)) or ""
        head, body = _label_split(txt)
        if head and body:
            hsz = _fit_sz(head, tw, int(th * 0.5), sz0=sz_head, min_sz=min_sz + 1)
            bsz = _fit_sz(body, tw, int(th * 0.5), sz0=sz_body, min_sz=min_sz)
            return [_md_line(head, hsz, (accent if strong else head_color), True),
                    _md_line(body, bsz, body_color, False)], None
        osz = _fit_sz(txt, tw, th, sz0=sz_one, min_sz=min_sz)
        return [_md_line(txt, osz, (accent if strong else one_color), strong)], \
            (_bullet_provenance_name(p) if provenance else None)

    def render_featurecards(slide, points, x, y, w, h, start=1):
        """特性图卡：2~3 列卡片，每卡**顶部居中一枚圆形语义图标** + 标题 + 说明——把并列亮点排成图文卡墙
        （与图标在左的横排 iconrows 错开：这里图标在上居中、更像产品特性卡）。列数随条数自适应，字号自适应绝不溢出。"""
        import math

        n = max(1, len(points))
        cols = 1 if n == 1 else (2 if n <= 4 else 3)
        rows = math.ceil(n / cols)
        gx = int(w * 0.03) if cols > 1 else 0
        gy = int(h * 0.05) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        for i, p in enumerate(points):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90)
            strong = bool(p.get("strong"))
            d = min(int(cw * 0.30), int(ch * 0.42), 760000)
            add_icon_badge(slide, cx + (cw - d) // 2, cy + int(ch * 0.10), d, _icon_of(p, start - 1 + i), filled=strong)
            ty = cy + int(ch * 0.10) + d + int(ch * 0.06)
            tw = cw - int(cw * 0.14)
            th = cy + ch - ty - int(ch * 0.06)
            lines, nm = _pt_text_lines(p, tw, th)
            add_text(slide, cx + int(cw * 0.07), ty, tw, th, lines,
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=4, name=nm)

    def render_zigzag(slide, points, x, y, w, h, start=1):
        """图文交错：整幅按行铺开，语义图标**左右交替**（奇数行图左文右、偶数行文左图右）——打破"图标永远在左"的
        单调、像杂志图文流。最多 6 行，行少时整体居中，字号自适应绝不溢出。"""
        n = max(1, min(6, len(points)))
        pts = points[:n]
        gap = int(h * 0.04)
        rh = min((h - gap * (n - 1)) // n, int(h * 0.26))
        used = rh * n + gap * (n - 1)
        oy = y + max(0, (h - used) // 2)
        d = min(int(rh * 0.66), 640000)
        for i, p in enumerate(pts):
            cy = oy + i * (rh + gap)
            add_card_panel(slide, x, cy, w, rh, border=True, alpha=90)
            strong = bool(p.get("strong"))
            if i % 2 == 0:                          # 图左文右
                ix = x + int(w * 0.03)
                tx = ix + d + int(w * 0.03)
                tw = x + w - tx - int(w * 0.04)
            else:                                   # 文左图右
                ix = x + w - int(w * 0.03) - d
                tx = x + int(w * 0.04)
                tw = ix - int(w * 0.03) - tx
            add_icon_badge(slide, ix, cy + (rh - d) // 2, d, _icon_of(p, start - 1 + i), filled=strong)
            lines, nm = _pt_text_lines(p, tw, rh)
            add_text(slide, tx, cy, tw, rh, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=3, name=nm)

    def render_accentcards(slide, points, x, y, w, h, start=1):
        """色带卡片：竖排卡片，每卡**左缘一道粗色带**（鎏金 / 次强调色逐条交替）+ 标题说明——左侧色带做视觉锚点、
        逐条换色，条理清晰又不呆板（与纯框竖卡 cards_right 错开）。卡高随条数自适应，字号自适应绝不溢出。"""
        n = max(1, len(points))
        gap = int(h * 0.035) if n > 1 else 0
        ch = (h - gap * (n - 1)) // n
        for i, p in enumerate(points):
            cy = y + i * (ch + gap)
            add_card_panel(slide, x, cy, w, ch, border=True, alpha=90)
            band = GOLD if i % 2 == 0 else ACCENT2
            bw = max(30000, int(w * 0.012))
            inset = int(ch * 0.12)                  # 色带上下内缩，避开卡片圆角
            add_bar(slide, x + int(w * 0.006), cy + inset, bw, ch - inset * 2, band)
            tx = x + int(w * 0.006) + bw + int(w * 0.03)
            tw = x + w - tx - int(w * 0.04)
            lines, nm = _pt_text_lines(p, tw, ch, accent=band)
            add_text(slide, tx, cy, tw, ch, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=4, name=nm)

    def render_sidebar(slide, points, x, y, w, h, start=1):
        """侧栏要点：左侧一条**竖向侧栏**（大号图标 + "N 项要点"计数）领起，右侧要点竖排逐条（鎏金圆点 + 文字）——
        像文章边栏导语 + 正文清单，主次分明。最多 7 条，字号随高自适应绝不溢出。"""
        n = max(1, len(points))
        rail_w = int(w * 0.26)
        gap = int(w * 0.035)
        add_card_panel(slide, x, y, rail_w, h, border=True, alpha=94)
        d = min(int(rail_w * 0.44), int(h * 0.28), 900000)
        add_icon_badge(slide, x + (rail_w - d) // 2, y + int(h * 0.16), d,
                       _icon_of(points[0] if points else {}, start - 1), filled=True)
        cy0 = y + int(h * 0.16) + d + int(h * 0.06)
        add_text(slide, x + int(rail_w * 0.08), cy0, rail_w - int(rail_w * 0.16), int(h * 0.30),
                 [(f"{n}", 48, GOLD, True), ("项要点", SZ_BODY - 2, CREAM, False)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=2)
        rx = x + rail_w + gap
        rw = x + w - rx
        rgap = int(h * 0.03) if n > 1 else 0
        rh = (h - rgap * (n - 1)) // n
        dot = max(90000, int(rh * 0.16))
        for i, p in enumerate(points):
            cy = y + i * (rh + rgap)
            oval = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(rx), Emu(cy + (rh - dot) // 2), Emu(dot), Emu(dot))
            oval.fill.solid()
            oval.fill.fore_color.rgb = _hex(GOLD)
            oval.line.fill.background()
            oval.shadow.inherit = False
            tx = rx + dot + int(rw * 0.03)
            tw = rx + rw - tx
            lines, nm = _pt_text_lines(p, tw, rh)
            add_text(slide, tx, cy, tw, rh, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=2, name=nm)

    def render_ribboncards(slide, points, x, y, w, h, start=1):
        """绶带卡片：2~3 列卡片，每卡**顶部一条鎏金圆角绶带**压标题，下方卡身放说明——像获奖绶带式的标题卡，
        比支柱卡更轻、更适合"短标题 + 说明"的并列要点。列数随条数自适应，字号自适应绝不溢出。"""
        import math

        n = max(1, len(points))
        cols = 1 if n == 1 else (2 if n <= 4 else 3)
        rows = math.ceil(n / cols)
        gx = int(w * 0.03) if cols > 1 else 0
        gy = int(h * 0.05) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        band_h = max(int(ch * 0.22), min(int(ch * 0.30), 760000))
        for i, p in enumerate(points):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90)
            strong = bool(p.get("strong"))
            ribbon_c = ACCENT2 if strong else GOLD
            band = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx), Emu(cy), Emu(cw), Emu(band_h))
            try:
                band.adjustments[0] = 0.14
            except Exception:  # noqa: BLE001
                pass
            band.fill.solid()
            band.fill.fore_color.rgb = _hex(ribbon_c)
            band.line.fill.background()
            band.shadow.inherit = False
            head, body = _label_split(p.get("text", ""))
            cap = head or p.get("text", "")
            csz = _fit_sz(cap, cw - int(cw * 0.12), band_h, sz0=SZ_BODY + 1, min_sz=11)
            add_text(slide, cx + int(cw * 0.06), cy, cw - int(cw * 0.12), band_h,
                     [(cap, csz, _ink_for(ribbon_c), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=0,
                     name=_verbatim_name(p, cap))
            btext = body if head else ""
            if btext:
                ty = cy + band_h + int(ch * 0.06)
                tw = cw - int(cw * 0.14)
                th = cy + ch - ty - int(ch * 0.06)
                bsz = _fit_sz(btext, tw, th, sz0=SZ_BODY, min_sz=11)
                add_text(slide, cx + int(cw * 0.07), ty, tw, th, [_md_line(btext, bsz, CREAM, False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=4)

    def render_notecards(slide, points, x, y, w, h, start=1):
        """便签卡：2~3 列宫格卡，每卡**左上角一枚小色标**（鎏金 / 次强调交替）像便利贴翻角——轻松活泼的要点罗列
        （与规整的卡片宫格 grid 错开）。列数随条数自适应，字号自适应绝不溢出。"""
        import math

        n = max(1, len(points))
        cols = min(n, 2 if n <= 6 else 3)
        rows = math.ceil(n / cols)
        gx = int(w * 0.035) if cols > 1 else 0
        gy = int(h * 0.05) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        for i, p in enumerate(points):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90)
            tab = GOLD if i % 2 == 0 else ACCENT2
            ts = max(120000, int(min(cw, ch) * 0.14))
            tab_sp = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx + int(cw * 0.06)),
                                            Emu(cy + int(ch * 0.10)), Emu(ts), Emu(ts))
            try:
                tab_sp.adjustments[0] = 0.3
            except Exception:  # noqa: BLE001
                pass
            tab_sp.fill.solid()
            tab_sp.fill.fore_color.rgb = _hex(tab)
            tab_sp.line.fill.background()
            tab_sp.shadow.inherit = False
            tx = cx + int(cw * 0.06)
            ty = cy + int(ch * 0.10) + ts + int(ch * 0.06)
            tw = cw - int(cw * 0.12)
            th = cy + ch - ty - int(ch * 0.06)
            lines, nm = _pt_text_lines(p, tw, th, accent=tab)
            add_text(slide, tx, ty, tw, th, lines, anchor=MSO_ANCHOR.TOP, space_after=4, name=nm)

    def render_duolist(slide, points, x, y, w, h, start=1):
        """双列清单：把较多要点分成**左右两列**，每条前一枚鎏金勾选圆点（✓）——一屏容纳更多条目又不拥挤
        （与单列勾选清单 checklist 错开，适合 4~10 条精炼要点）。字号自适应绝不溢出。"""
        n = max(1, len(points))
        gap = int(w * 0.05)
        cw = (w - gap) // 2
        for ci, colpts in enumerate((points[0::2], points[1::2])):
            cx = x + ci * (cw + gap)
            m = max(1, len(colpts))
            rgap = int(h * 0.035) if m > 1 else 0
            rh = (h - rgap * (m - 1)) // m
            for j, p in enumerate(colpts):
                cy = y + j * (rh + rgap)
                add_card_panel(slide, cx, cy, cw, rh, border=True, alpha=88)
                d = min(int(rh * 0.42), 380000)
                oval = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx + int(cw * 0.04)),
                                              Emu(cy + (rh - d) // 2), Emu(d), Emu(d))
                oval.fill.solid()
                oval.fill.fore_color.rgb = _hex(GOLD)
                oval.line.fill.background()
                oval.shadow.inherit = False
                add_text(slide, cx + int(cw * 0.04), cy + (rh - d) // 2, d, d,
                         [("✓", max(11, int(d / _EMU_PER_PT * 0.62)), _ink_for(GOLD), True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
                tx = cx + int(cw * 0.04) + d + int(cw * 0.04)
                tw = cx + cw - tx - int(cw * 0.04)
                lines, nm = _pt_text_lines(p, tw, rh)
                add_text(slide, tx, cy, tw, rh, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=2, name=nm)

    def render_iconband(slide, points, x, y, w, h, start=1):
        """图标横条：一条**通栏横带**平均分成 N 格，每格一枚图标 + 标签，格间以细鎏金线分隔——把 3~6 个并列要点
        压成一条紧凑图标带（居中一条，与横排独立卡 row 错开）。标签自适应绝不溢出。"""
        n = max(1, min(6, len(points)))
        pts = points[:n]
        band_h = min(h, int(h * 0.5))
        by = y + (h - band_h) // 2
        add_card_panel(slide, x, by, w, band_h, border=True, alpha=92)
        seg = w // n
        d = min(int(seg * 0.34), int(band_h * 0.40), 700000)
        for i, p in enumerate(pts):
            sx = x + i * seg
            if i > 0:                               # 格间细分隔线（落在卡内、不触边）
                add_bar(slide, sx, by + int(band_h * 0.16), max(12000, int(w * 0.003)),
                        band_h - int(band_h * 0.32), GOLD)
            strong = bool(p.get("strong"))
            add_icon_badge(slide, sx + (seg - d) // 2, by + int(band_h * 0.12), d, _icon_of(p, start - 1 + i), filled=strong)
            ty = by + int(band_h * 0.12) + d + int(band_h * 0.06)
            tw = seg - int(seg * 0.14)
            th = by + band_h - ty - int(band_h * 0.06)
            lines, nm = _pt_text_lines(p, tw, th, sz_one=SZ_BODY, min_sz=10)
            add_text(slide, sx + int(seg * 0.07), ty, tw, th, lines,
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=2, name=nm)

    def render_framecards(slide, points, x, y, w, h, start=1):
        """边框卡：2~3 列**极简描边卡**（透明卡身 + 细边框 + 标题下一道短鎏金下划线）——留白干净、克制专业
        （与实底特性图卡 featurecards 错开、走克制风）。列数随条数自适应，字号自适应绝不溢出。"""
        import math

        n = max(1, len(points))
        cols = 1 if n == 1 else (2 if n <= 4 else 3)
        rows = math.ceil(n / cols)
        gx = int(w * 0.035) if cols > 1 else 0
        gy = int(h * 0.055) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        for i, p in enumerate(points):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            fr = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx), Emu(cy), Emu(cw), Emu(ch))
            try:
                fr.adjustments[0] = 0.05
            except Exception:  # noqa: BLE001
                pass
            fr.fill.background()
            fr.line.color.rgb = _hex(CARD_BORDER if LIGHT else GOLD)
            fr.line.width = Pt(1.0)
            fr.shadow.inherit = False
            strong = bool(p.get("strong"))
            padx = int(cw * 0.08)
            tx = cx + padx
            tw = cw - padx * 2
            head, body = _label_split(p.get("text", ""))
            if head and body:
                ty = cy + int(ch * 0.16)
                hsz = _fit_sz(head, tw, int(ch * 0.30), sz0=SZ_BODY + 2, min_sz=12)
                add_text(slide, tx, ty, tw, int(ch * 0.30), [_md_line(head, hsz, (GOLD if strong else TEXT_LIGHT), True)],
                         anchor=MSO_ANCHOR.TOP, space_after=2)
                uy = ty + int(ch * 0.30)
                add_bar(slide, tx, uy, max(280000, int(cw * 0.16)), max(24000, int(ch * 0.014)), GOLD)  # 短下划线
                by2 = uy + int(ch * 0.06)
                bh2 = cy + ch - by2 - int(ch * 0.08)
                bsz = _fit_sz(body, tw, bh2, sz0=SZ_BODY - 1, min_sz=11)
                add_text(slide, tx, by2, tw, bh2, [_md_line(body, bsz, MUTED, False)], anchor=MSO_ANCHOR.TOP, space_after=3)
            else:
                one = p.get("text", "")
                osz = _fit_sz(one, tw, ch, sz0=SZ_BODY, min_sz=11)
                add_text(slide, tx, cy, tw, ch, [_md_line(one, osz, (GOLD if strong else CREAM), strong)],
                         anchor=MSO_ANCHOR.MIDDLE, space_after=3, name=_bullet_provenance_name(p))

    def render_statement(slide, points, x, y, w, h, start=1):
        """主张要点：**顶部一张主张大卡**（第一条＝核心主张、大字加粗）领起，下方若干支撑要点小卡横排——
        专给"先亮观点、再列支撑"的收束式要点（与左右布局的主次聚焦 spotlight 错开：这里上下布局、主张更醒目）。"""
        import math

        n = max(1, len(points))
        hero = points[0] if points else {"text": ""}
        rest = points[1:]
        hero_h = int(h * 0.34) if rest else h
        add_card_panel(slide, x, y, w, hero_h, border=True, alpha=94)
        htext = hero.get("text", "") if isinstance(hero, dict) else str(hero)
        hsz = _fit_sz(htext, w - int(w * 0.12), hero_h, sz0=SZ_TITLE, min_sz=15)
        add_text(slide, x + int(w * 0.06), y, w - int(w * 0.12), hero_h,
                 [(htext, hsz, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
                 space_after=4, name=_verbatim_name(hero, htext))
        if not rest:
            return
        by = y + hero_h + int(h * 0.05)
        bh = y + h - by
        m = len(rest)
        cols = min(m, 3)
        rows = math.ceil(m / cols)
        gx = int(w * 0.03) if cols > 1 else 0
        gy = int(h * 0.04) if rows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        chh = (bh - gy * (rows - 1)) // rows
        barw = max(24000, int(cw * 0.012))
        for i, p in enumerate(rest):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = by + row * (chh + gy)
            add_card_panel(slide, cx, cy, cw, chh, border=True, alpha=88)
            band = GOLD if i % 2 == 0 else ACCENT2
            add_bar(slide, cx + int(cw * 0.05), cy + int(chh * 0.16), barw, chh - int(chh * 0.32), band)
            tx = cx + int(cw * 0.05) + barw + int(cw * 0.04)
            tw = cx + cw - tx - int(cw * 0.05)
            lines, nm = _pt_text_lines(p, tw, chh, accent=band)
            add_text(slide, tx, cy, tw, chh, lines, anchor=MSO_ANCHOR.MIDDLE, space_after=2, name=nm)

    # —— 数据·图表再扩充 10 种（用户 2026-07-11「数据·图表再加 10 种」）——————————————————————————
    #   全部**只用保真形状**（圆角矩形 / 正圆 / 五角星 / 细矩形条）与**已充分门禁的原生图表**（render_chart），
    #   前端 CSS/SVG 与逆读器都能 1:1 还原（预览＝导出分毫不差）；每处文字都过 _fit_label/_fit_sz 防溢出、
    #   每个形状创建都 try 包住失配不崩。数据形状由 _decide_layout 的 _fits 把关，装不下自动回落、绝不渲畸形图。
    def render_columnchart(slide, items, x, y, w, h):
        """纵向柱状图：把一页"标签=数值"（bar_items）画成**原生簇状柱**——与横向对比条同源数据、纵向铺开比高低。
        薄封装在已充分门禁过的 render_chart 之上，复用成熟原生图表管道、风险低；不足 2 项不画、静默退出绝不产空壳。"""
        cats = [str(lbl) for (lbl, _v, _d) in items][:12]
        vals = [float(v) for (_l, v, _d) in items][:12]
        if len(cats) < 2:
            return
        try:
            render_chart(slide, {"type": "column", "cats": cats, "series": [("数值", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_donutchart(slide, points, x, y, w, h):
        """占比圆环图：把一页"类别 + 占比/数值"（_share_split 拆出）画成**原生圆环图**——与构成饼图同源，中空更
        现代、中心留白透气。薄封装在 render_chart 之上，各片占比按各值占总和自动算，传绝对值/百分比皆可；不足 2 类不画。"""
        cats, vals = [], []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _share_split(p.get("text", ""))
            if sp:
                cats.append(sp[0])
                vals.append(sp[1])
        cats, vals = cats[:8], vals[:8]
        if len(cats) < 2:
            return
        try:
            render_chart(slide, {"type": "doughnut", "cats": cats, "series": [("占比", vals)]}, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass

    def render_progressbars(slide, points, x, y, w, h):
        """进度条看板：每行"标签 + 水平进度轨(浅底) + 鎏金进度条(按百分比充满) + 右侧百分比"——把一页多个完成度
        （_pct_split 拆出）并排成清爽进度清单，比多个仪表盘更省地方、逐项高低一目了然。字号自适应、绝不溢出；不足 2 项不画。"""
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _pct_split(p.get("text", ""))
            if sp:
                rows.append(sp)
        rows = rows[:7]
        n = len(rows)
        if n < 2:
            return
        gap = int(h * 0.05)
        rowh = (h - gap * (n - 1)) // n
        barh = min(int(rowh * 0.42), 360000)
        label_w = int(w * 0.26)
        track_x = x + label_w
        track_w = int(w * 0.60)
        for i, (label, pct, disp) in enumerate(rows):
            ry = y + i * (rowh + gap)
            lsz, lab = _fit_label(label, label_w - int(w * 0.02), rowh, fmax=SZ_BODY, fmin=11)
            add_text(slide, x, ry, label_w - int(w * 0.02), rowh,
                     [(lab, lsz, TEXT_LIGHT, False)], anchor=MSO_ANCHOR.MIDDLE)
            by0 = ry + (rowh - barh) // 2
            try:
                tr = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(track_w), Emu(barh))
                tr.fill.solid()
                tr.fill.fore_color.rgb = _hex(CARD_BORDER if LIGHT else NAVY_HI)
                tr.line.fill.background()
                tr.shadow.inherit = False
                tr.adjustments[0] = 0.5
                fillw = max(int(track_w * 0.04), int(track_w * (pct / 100.0)))
                bar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(fillw), Emu(barh))
                bar.fill.solid()
                bar.fill.fore_color.rgb = _hex(GOLD)
                bar.line.fill.background()
                bar.shadow.inherit = False
                bar.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            vx = track_x + track_w + int(w * 0.012)
            add_text(slide, vx, ry, max(1, x + w - vx), rowh,
                     [(disp, SZ_BODY, GOLD, True)], anchor=MSO_ANCHOR.MIDDLE)

    def render_lollipop(slide, items, x, y, w, h):
        """棒棒糖图：每行一根细茎 + 端点圆点（按最大值归一）+ 数值——比实心条更轻盈、点睛在"端点位置"，一样一眼比长短。
        茎/点全用保真形状（细矩形 + 正圆），数值如实标在点后；不足 2 项不画、静默退出绝不产空壳。"""
        n = len(items)
        if n < 2:
            return
        maxv = max((abs(v) for _, v, _ in items), default=1.0) or 1.0
        gap = int(h * 0.05)
        rowh = (h - gap * (n - 1)) // n
        label_w = int(w * 0.20)
        track_x = x + label_w
        track_w = int(w * 0.56)
        stemh = max(18000, int(h * 0.006))
        dot = min(int(rowh * 0.5), 300000)
        for i, (label, val, disp) in enumerate(items):
            ry = y + i * (rowh + gap)
            cy = ry + rowh // 2
            lsz, lab = _fit_label(label, label_w - int(w * 0.015), rowh, fmax=SZ_BODY, fmin=11)
            add_text(slide, x, ry, label_w - int(w * 0.015), rowh,
                     [(lab, lsz, TEXT_LIGHT, False)], anchor=MSO_ANCHOR.MIDDLE)
            ln = max(int(track_w * 0.06), int(track_w * (abs(val) / maxv)))
            try:
                add_bar(slide, track_x, cy - stemh // 2, ln, stemh, GOLD)
                d = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(track_x + ln - dot // 2), Emu(cy - dot // 2), Emu(dot), Emu(dot))
                d.fill.solid()
                d.fill.fore_color.rgb = _hex(GOLD)
                d.line.fill.background()
                d.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            vx = track_x + ln + dot // 2 + int(w * 0.008)
            add_text(slide, vx, ry, max(1, x + w - vx), rowh,
                     _num_unit_runs(disp, SZ_BODY, GOLD), anchor=MSO_ANCHOR.MIDDLE)

    def render_rankbars(slide, items, x, y, w, h):
        """数据排行榜：按数值从高到低排序，每行"名次奖牌圆(前三鎏金) + 标签 + 比例条 + 数值"——把对比数据做成带名次
        的榜单，冠亚季一眼锁定。奖牌/条全用保真形状；不足 2 项不画、静默退出绝不产空壳。"""
        rows = sorted(items, key=lambda it: abs(it[1]), reverse=True)
        n = len(rows)
        if n < 2:
            return
        maxv = max((abs(v) for _, v, _ in rows), default=1.0) or 1.0
        gap = int(h * 0.045)
        rowh = (h - gap * (n - 1)) // n
        medal = min(int(rowh * 0.62), 430000)
        label_w = int(w * 0.24)
        track_x = x + medal + int(w * 0.02) + label_w
        track_w = int(w * 0.42)
        barh = min(int(rowh * 0.46), 340000)
        for i, (label, val, disp) in enumerate(rows):
            ry = y + i * (rowh + gap)
            cy = ry + rowh // 2
            mcol = GOLD if i < 3 else (CHART_NEUTRAL if not LIGHT else CARD_BORDER)
            try:
                md = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(x), Emu(cy - medal // 2), Emu(medal), Emu(medal))
                md.fill.solid()
                md.fill.fore_color.rgb = _hex(mcol)
                md.line.fill.background()
                md.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, x, cy - medal // 2, medal, medal,
                     [(str(i + 1), max(14, int(medal / _EMU_PER_PT * 0.5)), _ink_for(mcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            lx = x + medal + int(w * 0.02)
            lsz, lab = _fit_label(label, label_w - int(w * 0.015), rowh, fmax=SZ_BODY, fmin=11)
            add_text(slide, lx, ry, label_w - int(w * 0.015), rowh,
                     [(lab, lsz, TEXT_LIGHT, False)], anchor=MSO_ANCHOR.MIDDLE)
            by0 = cy - barh // 2
            try:
                tr = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(track_w), Emu(barh))
                tr.fill.solid()
                tr.fill.fore_color.rgb = _hex(CARD_BORDER if LIGHT else NAVY_HI)
                tr.line.fill.background()
                tr.shadow.inherit = False
                tr.adjustments[0] = 0.5
                bl = max(int(track_w * 0.06), int(track_w * (abs(val) / maxv)))
                bar = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(track_x), Emu(by0), Emu(bl), Emu(barh))
                bar.fill.solid()
                bar.fill.fore_color.rgb = _hex(GOLD if i < 3 else ACCENT2)
                bar.line.fill.background()
                bar.shadow.inherit = False
                bar.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            vx = track_x + track_w + int(w * 0.012)
            add_text(slide, vx, ry, max(1, x + w - vx), rowh,
                     _num_unit_runs(disp, SZ_BODY, GOLD), anchor=MSO_ANCHOR.MIDDLE)

    def render_pictograph(slide, items, x, y, w, h):
        """图形单位图：每行用一排小圆点表示数量（每点＝固定单位量，按最大值定单位），点越多值越大——把枯燥数字变成
        可数的图形单位，直观又亲切。每行最多 10 点（真实值仍以行尾数字为准），点/值全保真；不足 2 项不画。"""
        n = len(items)
        if n < 2:
            return
        maxv = max((abs(v) for _, v, _ in items), default=1.0) or 1.0
        per = maxv / 10.0 if maxv > 0 else 1.0
        gap = int(h * 0.05)
        rowh = (h - gap * (n - 1)) // n
        label_w = int(w * 0.24)
        dots_x = x + label_w
        dots_w = int(w * 0.56)
        d = min(int(rowh * 0.44), int(dots_w / 11), 260000)
        dgap = max(6000, int((dots_w - d * 10) / 9))
        for i, (label, val, disp) in enumerate(items):
            ry = y + i * (rowh + gap)
            cy = ry + rowh // 2
            lsz, lab = _fit_label(label, label_w - int(w * 0.015), rowh, fmax=SZ_BODY, fmin=11)
            add_text(slide, x, ry, label_w - int(w * 0.015), rowh,
                     [(lab, lsz, TEXT_LIGHT, False)], anchor=MSO_ANCHOR.MIDDLE)
            cnt = max(1, min(10, int(round(abs(val) / per)) if per > 0 else 1))
            for k in range(cnt):
                dx = dots_x + k * (d + dgap)
                try:
                    o = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(dx), Emu(cy - d // 2), Emu(d), Emu(d))
                    o.fill.solid()
                    o.fill.fore_color.rgb = _hex(GOLD)
                    o.line.fill.background()
                    o.shadow.inherit = False
                except Exception:  # noqa: BLE001
                    pass
            vx = dots_x + dots_w + int(w * 0.012)
            add_text(slide, vx, ry, max(1, x + w - vx), rowh,
                     _num_unit_runs(disp, SZ_BODY, GOLD), anchor=MSO_ANCHOR.MIDDLE)

    def render_scorecards(slide, points, x, y, w, h):
        """星级评分卡：每维度一张卡，五颗星按分值点亮（实心＝得分、暗星＝未达）+ 下方数值——把"维度+分值"做成直觉的
        星级评价，好坏一眼看清。星用保真五角星、分值如实标注；不足 2 项不画。星级仅为可视化，精确值以数字为准。"""
        import math as _m
        rows_data = []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _score_split(p.get("text", ""))
            if sp:
                rows_data.append(sp)
        rows_data = rows_data[:8]
        n = len(rows_data)
        if n < 2:
            return
        maxv = max((v for _, v in rows_data), default=10.0)
        scale = 10.0 if maxv <= 10 else 100.0
        cols = 2 if n <= 4 else 3
        rrows = _m.ceil(n / cols)
        gx = int(w * 0.03) if cols > 1 else 0
        gy = int(h * 0.05) if rrows > 1 else 0
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rrows - 1)) // rrows
        star = min(int(cw * 0.15), int(ch * 0.30), 300000)
        sgap = max(4000, int(star * 0.12))
        for i, (label, val) in enumerate(rows_data):
            col, row = i % cols, i // cols
            cx = x + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90, radius=0.08)
            lsz, lab = _fit_label(label, cw - int(cw * 0.14), int(ch * 0.28), fmax=SZ_BODY + 1, fmin=11)
            add_text(slide, cx + int(cw * 0.07), cy + int(ch * 0.10), cw - int(cw * 0.14), int(ch * 0.28),
                     [(lab, lsz, TEXT_LIGHT, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            filled = max(0, min(5, int(round(val / scale * 5))))
            total_w = star * 5 + sgap * 4
            sx0 = cx + (cw - total_w) // 2
            sy = cy + int(ch * 0.44)
            for k in range(5):
                sx = sx0 + k * (star + sgap)
                try:
                    st = slide.shapes.add_shape(MSO_SHAPE.STAR_5_POINT, Emu(sx), Emu(sy), Emu(star), Emu(star))
                    st.fill.solid()
                    st.fill.fore_color.rgb = _hex(GOLD if k < filled else (CARD_BORDER if LIGHT else NAVY_HI))
                    st.line.fill.background()
                    st.shadow.inherit = False
                except Exception:  # noqa: BLE001
                    pass
            vtxt = ("%g" % val) if scale == 100 else ("%g / %g" % (val, scale))
            add_text(slide, cx + int(cw * 0.07), cy + int(ch * 0.74), cw - int(cw * 0.14), int(ch * 0.22),
                     [(vtxt, SZ_BODY, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)

    def render_kpigrid(slide, items, x, y, w, h):
        """指标矩阵：把关键数字排成整齐磁贴阵，每格顶部一道强调色条（鎏金/次色交替）+ 大数值 + 指标名——比松散数字卡
        更有"驾驶舱"的整体感。数值大号自适应、绝不溢出；2~3 列随条数自适应。"""
        import math as _m
        n = len(items)
        if n < 2:
            return
        cols = 2 if n <= 4 else 3
        rrows = _m.ceil(n / cols)
        gx = int(w * 0.028)
        gy = int(h * 0.06)
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rrows - 1)) // rrows
        for i, (val, label) in enumerate(items):
            col, row = i % cols, i // cols
            in_row = cols if row < rrows - 1 else (n - cols * (rrows - 1))
            x_off = (cols - in_row) * (cw + gx) // 2
            cx = x + x_off + col * (cw + gx)
            cy = y + row * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=90, radius=0.06)
            add_bar(slide, cx, cy, cw, max(24000, int(ch * 0.06)), GOLD if i % 2 == 0 else ACCENT2)
            _tw_pt = (cw - int(cw * 0.14)) / _EMU_PER_PT
            vsz = int(min(40, max(16, (_tw_pt * 0.82 - 14) / max(1.0, _disp_len(val)))))
            add_text(slide, cx + int(cw * 0.07), cy + int(ch * 0.16), cw - int(cw * 0.14), int(ch * 0.46),
                     _num_unit_runs(val, vsz, GOLD), align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            lsz, lab = _fit_label(label, cw - int(cw * 0.14), int(ch * 0.28), fmax=13, fmin=10)
            add_text(slide, cx + int(cw * 0.07), cy + int(ch * 0.64), cw - int(cw * 0.14), int(ch * 0.28),
                     [(lab, lsz, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)

    def render_bignumber(slide, items, x, y, w, h):
        """巨型数字：把 2~4 个最关键的数字放到最大——每个占一栏、超大号数值 + 指标名，栏间一道细分隔条。专给"一句话
        三个硬指标"的高光页，冲击力最强。数值随栏宽自适应到极大、绝不溢出。"""
        pts = items[:4]
        n = len(pts)
        if n < 2:
            return
        gap = int(w * 0.03)
        cw = (w - gap * (n - 1)) // n
        for i, (val, label) in enumerate(pts):
            cx = x + i * (cw + gap)
            if i > 0:
                add_bar(slide, cx - gap // 2 - max(9000, int(w * 0.001)), y + int(h * 0.18),
                        max(18000, int(w * 0.002)), int(h * 0.64), CARD_BORDER)
            _tw_pt = (cw - int(cw * 0.10)) / _EMU_PER_PT
            vsz = int(min(96, max(28, (_tw_pt * 0.9 - 12) / max(1.0, _disp_len(val)))))
            add_text(slide, cx + int(cw * 0.05), y + int(h * 0.18), cw - int(cw * 0.10), int(h * 0.44),
                     _num_unit_runs(val, vsz, GOLD), align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            lsz, lab = _fit_label(label, cw - int(cw * 0.10), int(h * 0.24), fmax=SZ_BODY + 1, fmin=11)
            add_text(slide, cx + int(cw * 0.05), y + int(h * 0.64), cw - int(cw * 0.10), int(h * 0.24),
                     [(lab, lsz, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)

    def render_thermometer(slide, points, x, y, w, h):
        """温度计进度：每项一支竖直"温度计"，鎏金液柱从底部按百分比升起 + 顶部百分比 + 底部标签——把多个完成度竖起来
        并排比高低，比横条更有"注满"的进度感。管用保真圆角矩形、液柱用矩形，百分比如实标注；不足 2 项不画。"""
        rows = []
        for p in points:
            if not isinstance(p, dict):
                continue
            sp = _pct_split(p.get("text", ""))
            if sp:
                rows.append(sp)
        rows = rows[:6]
        n = len(rows)
        if n < 2:
            return
        gap = int(w * 0.04)
        cw = (w - gap * (n - 1)) // n
        tube_w = min(int(cw * 0.36), 520000)
        tube_h = int(h * 0.62)
        top_y = y + int(h * 0.08)
        for i, (label, pct, disp) in enumerate(rows):
            cx = x + i * (cw + gap)
            tx = cx + (cw - tube_w) // 2
            add_text(slide, cx, y, cw, int(h * 0.08), [(disp, SZ_BODY, GOLD, True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            try:
                tube = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(tx), Emu(top_y), Emu(tube_w), Emu(tube_h))
                tube.fill.solid()
                tube.fill.fore_color.rgb = _hex(CARD_BORDER if LIGHT else NAVY_HI)
                tube.line.fill.background()
                tube.shadow.inherit = False
                tube.adjustments[0] = 0.5
                fh = max(int(tube_h * 0.04), int(tube_h * (pct / 100.0)))
                add_bar(slide, tx, top_y + tube_h - fh, tube_w, fh, GOLD)
            except Exception:  # noqa: BLE001
                pass
            lsz, lab = _fit_label(label, cw - int(w * 0.005), int(h * 0.22), fmax=13, fmin=10)
            add_text(slide, cx, top_y + tube_h + int(h * 0.02), cw, int(h * 0.22),
                     [(lab, lsz, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)

    def render_versus(slide, points, x, y, w, h):
        """正面对决（versus / head-to-head）：左右两块等高面板夹着正中一枚强调色圆徽「VS」——两方针锋相对
        并列对峙（左沉静、右强调），每方「标签：说明」拆成面板头条（标签加粗）＋ 正文要点（说明按 、，/／;； 切成
        带鎏金圆点的要点行）。给"甲方 vs 乙方 / 我方与对方 / 两种路线正面较量"这类**对峙式**内容——与前后对比
        （示单向转变的箭头）、双栏（中性并列）都不同，这是**对抗**语义。圆徽（oval）/ 面板创建异常优雅退化、绝不崩；
        文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:2]
        while len(pts) < 2:
            pts.append({"text": ""})
        badge = min(int(w * 0.11), int(h * 0.30), 1150000)
        gap = badge + int(w * 0.02)
        pw = (w - gap) // 2
        ph = int(h * 0.9)
        py = y + (h - ph) // 2
        hdr_h = int(ph * 0.17)
        _sep = re.compile(r"[、，,;；/／\n]+")
        for i in range(2):
            is_r = (i == 1)
            px = x if i == 0 else (x + pw + gap)
            add_card_panel(slide, px, py, pw, ph, border=True, alpha=(96 if is_r else 90), radius=0.05)
            head, body = _label_split(pts[i].get("text", ""))
            if not head:
                head, body = (pts[i].get("text", "") or "").strip(), ""
            hcol = GOLD if is_r else (CARD_BORDER if LIGHT else NAVY_HI)
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(px), Emu(py), Emu(pw), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background()
                hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.10
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            innerw = pw - int(pw * 0.14)
            hsz = 20
            while hsz > 13 and _lines_at(head, hsz, innerw) > 1:
                hsz -= 1
            add_text(slide, px, py, pw, hdr_h, [(head, hsz, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            feats = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            innerx = px + int(pw * 0.08)
            ty = py + hdr_h + int(ph * 0.06)
            th = py + ph - ty - int(ph * 0.06)
            if feats:
                fsz = SZ_BODY
                while fsz > 11 and len(feats) * int(fsz * 1.9 * _EMU_PER_PT) > th:
                    fsz -= 1
                runs = [("·  " + f, fsz, (MUTED if (LIGHT and not is_r) else CREAM), False) for f in feats]
                add_text(slide, innerx, ty, innerw, th, runs, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=6)
        bx = x + pw + (gap - badge) // 2
        by = y + (h - badge) // 2
        try:
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(bx), Emu(by), Emu(badge), Emu(badge))
            _shape_fill(ov, ACCENT2)
            ov.line.color.rgb = _hex(GOLD)
            ov.line.width = Pt(1.75)
            ov.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        vsz = max(14, int(badge / _EMU_PER_PT * 0.42))
        add_text(slide, bx, by, badge, badge, [("VS", vsz, _ink_for(ACCENT2), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_proscons(slide, points, x, y, w, h):
        """利弊清单（pros & cons）：左右两栏——左"利/优"（鎏金 ✓ 圆点）、右"弊/劣"（沉静 ✗ 圆点），
        每栏「标签：说明」拆成栏头（标签，默认"优势 / 不足"）＋ 逐条要点（说明按 、，/／;； 切行、各带一枚圆点勾/叉）。
        给"利与弊 / 优缺点 / 好处与代价 / 正反两面"类内容做**正反并列清单**——与双栏（中性对照）、痛点对策（逐行配对）
        都不同，这是**同一事物的两面**。✓/✗ 用文字勾叉 + 小圆点标记（处处渲染一致）；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:2]
        while len(pts) < 2:
            pts.append({"text": ""})
        gap = int(w * 0.045)
        cw = (w - gap) // 2
        ph = int(h * 0.9)
        py = y + (h - ph) // 2
        hdr_h = int(ph * 0.16)
        defaults = ["优势", "不足"]
        _sep = re.compile(r"[、，,;；/／\n]+")
        dot = min(int(cw * 0.05), int(ph * 0.07), 300000)
        for i in range(2):
            is_con = (i == 1)
            cx = x if i == 0 else (x + cw + gap)
            add_card_panel(slide, cx, py, cw, ph, border=True, alpha=92, radius=0.05)
            head, body = _label_split(pts[i].get("text", ""))
            if not head:
                head, body = defaults[i], (pts[i].get("text", "") or "").strip()
            hcol = ACCENT2 if is_con else GOLD
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx), Emu(py), Emu(cw), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background()
                hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.12
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, cx, py, cw, hdr_h, [(head, 18, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            feats = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            if not feats and body:
                feats = [body]
            ty0 = py + hdr_h + int(ph * 0.06)
            th = py + ph - ty0 - int(ph * 0.05)
            n2 = max(1, len(feats))
            row_h = min(th // n2, int(ph * 0.2))
            glyph = "✗" if is_con else "✓"
            gcol = ACCENT2 if is_con else GOLD
            tx = cx + int(cw * 0.06) + dot + int(cw * 0.04)
            tw = cx + cw - tx - int(cw * 0.05)
            fsz = SZ_BODY
            while fsz > 11 and any(_lines_at(f, fsz, tw) * int(fsz * 1.3 * _EMU_PER_PT) > row_h for f in feats):
                fsz -= 1
            for j, f in enumerate(feats):
                ry = ty0 + j * row_h
                gx = cx + int(cw * 0.06)
                gy = ry + (row_h - dot) // 2
                try:
                    oc = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(gx), Emu(gy), Emu(dot), Emu(dot))
                    _shape_fill(oc, gcol)
                    oc.line.fill.background()
                    oc.shadow.inherit = False
                except Exception:  # noqa: BLE001
                    pass
                gsz = max(9, int(dot / _EMU_PER_PT * 0.6))
                add_text(slide, gx, gy, dot, dot, [(glyph, gsz, _ink_for(gcol), True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
                add_text(slide, tx, ry, tw, row_h, [(f, fsz, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2)

    def render_scalebalance(slide, points, x, y, w, h):
        """天平权衡（balance / weigh-up）：正中一枚菱形支点顶起一根水平横梁，梁两端各用细吊索垂下一只圆角"托盘"
        面板——左右两方放上秤"称一称"，直观呈现取舍与权衡。给"权衡 / 取舍 / 利弊平衡 / 孰轻孰重 / 鱼与熊掌"类内容——
        比纯双栏更有"掂量比较"的意味。每方「标签：说明」拆成托盘头条（标签）＋ 正文（说明）。菱形(diamond)/ 横梁 /
        吊索 / 托盘创建异常优雅退化、绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:2]
        while len(pts) < 2:
            pts.append({"text": ""})
        cx = x + w // 2
        piv = min(int(w * 0.06), int(h * 0.13), 520000)
        beam_y = y + int(h * 0.24)
        beam_w = int(w * 0.72)
        beam_x = cx - beam_w // 2
        beam_h = max(int(h * 0.02), 44000)
        post_w = max(int(w * 0.014), 50000)
        add_bar(slide, cx - post_w // 2, beam_y, post_w, int(h * 0.09), GOLD)   # 立柱（横梁往下的支撑）
        add_bar(slide, beam_x, beam_y, beam_w, beam_h, GOLD)                    # 横梁
        try:
            dm = slide.shapes.add_shape(MSO_SHAPE.DIAMOND, Emu(cx - piv // 2), Emu(beam_y - piv // 2), Emu(piv), Emu(piv))
            _shape_fill(dm, ACCENT2)
            dm.line.fill.background()
            dm.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        pan_w = int(w * 0.4)
        pan_h = int(h * 0.5)
        pan_y = beam_y + int(h * 0.16)
        rope = max(int(w * 0.006), 20000)
        anchors = (beam_x + int(beam_w * 0.12), beam_x + beam_w - int(beam_w * 0.12))
        hdr_h = int(pan_h * 0.2)
        for i in range(2):
            is_r = (i == 1)
            ax = anchors[i]
            panx = max(x, min(ax - pan_w // 2, x + w - pan_w))
            add_bar(slide, ax - rope // 2, beam_y, rope, pan_y - beam_y, GOLD)   # 吊索
            add_card_panel(slide, panx, pan_y, pan_w, pan_h, border=True, alpha=94, radius=0.06)
            head, body = _label_split(pts[i].get("text", ""))
            if not head:
                head, body = (pts[i].get("text", "") or "").strip(), ""
            hcol = GOLD if is_r else (CARD_BORDER if LIGHT else NAVY_HI)
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(panx), Emu(pan_y), Emu(pan_w), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background()
                hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.12
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            innerw = pan_w - int(pan_w * 0.14)
            hsz = 17
            while hsz > 12 and _lines_at(head, hsz, innerw) > 1:
                hsz -= 1
            add_text(slide, panx, pan_y, pan_w, hdr_h, [(head, hsz, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            innerx = panx + int(pan_w * 0.08)
            ty = pan_y + hdr_h + int(pan_h * 0.08)
            th = pan_y + pan_h - ty - int(pan_h * 0.08)
            bsz = SZ_BODY
            while bsz > 11 and _lines_at(body, bsz, innerw) * int(bsz * 1.4 * _EMU_PER_PT) > th:
                bsz -= 1
            add_text(slide, innerx, ty, innerw, th, [(body, bsz, (MUTED if (LIGHT and not is_r) else CREAM), False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=4)

    def render_splitpanel(slide, points, x, y, w, h):
        """一分为二（split panel）：一整块面板从正中被一道鎏金分隔轴劈成左右两半——同一画面里的两种立场 /
        两个侧面，浑然一体又泾渭分明。给"一体两面 / 左右分立 / 分屏对照 / 一分为二"类内容——与"两块独立面板 + VS 圆徽"
        的正面对决不同，这是**同一整体的两面**。每半「标签：说明」拆成小标题（标签，左右各用强调 / 铜橙色）＋ 正文。
        面板 / 分隔轴创建异常优雅退化、绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:2]
        while len(pts) < 2:
            pts.append({"text": ""})
        ph = int(h * 0.9)
        py = y + (h - ph) // 2
        add_card_panel(slide, x, py, w, ph, border=True, alpha=93, radius=0.05)
        cx = x + w // 2
        axw = max(int(w * 0.006), 20000)
        add_bar(slide, cx - axw // 2, py + int(ph * 0.08), axw, ph - int(ph * 0.16), GOLD)   # 中央分隔轴
        half_w = w // 2
        for i in range(2):
            is_r = (i == 1)
            hx = x if i == 0 else cx
            head, body = _label_split(pts[i].get("text", ""))
            if not head:
                head, body = (pts[i].get("text", "") or "").strip(), ""
            innerx = hx + int(half_w * 0.12)
            innerw = half_w - int(half_w * 0.2)
            lcol = GOLD if is_r else ACCENT2
            ty = py + int(ph * 0.14)
            add_text(slide, innerx, ty, innerw, int(ph * 0.16), [(head, 19, lcol, True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=3)
            by = ty + int(ph * 0.18)
            bh = py + ph - by - int(ph * 0.08)
            bsz = SZ_BODY
            while bsz > 11 and _lines_at(body, bsz, innerw) * int(bsz * 1.45 * _EMU_PER_PT) > bh:
                bsz -= 1
            add_text(slide, innerx, by, innerw, bh, [(body, bsz, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, name=_verbatim_name(pts[i], body))

    def render_clash(slide, points, x, y, w, h):
        """针锋相对（clash / head-on）：上下两块通栏面板夹着中央一枚强调色焦点圆——上方面板向下探出箭头、
        下方面板向上顶出箭头，两股力量在正中"焦点"处对撞，凸显"较量 / 交锋 / 白热化"的对峙张力。给"两强相争 /
        针锋相对 / 上下对峙 / 正面交锋"类内容做**纵向对撞式**呈现——与左右并列的正面对决、单向转变的前后对比都
        不同，是上下夹击的对抗。每方「标签：说明」拆成头条（标签）＋ 正文（说明）。上/下箭头(downArrow/upArrow) +
        焦点圆(oval)创建异常优雅退化、绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:2]
        while len(pts) < 2:
            pts.append({"text": ""})
        badge = min(int(h * 0.18), int(w * 0.14), 900000)
        gap = int(h * 0.045)
        panel_h = (h - badge - gap * 2) // 2
        cx = x + w // 2
        for i in range(2):
            is_bot = (i == 1)
            pyr = y if i == 0 else (y + panel_h + gap * 2 + badge)
            add_card_panel(slide, x, pyr, w, panel_h, border=True, alpha=(96 if is_bot else 90), radius=0.05)
            head, body = _label_split(pts[i].get("text", ""))
            if not head:
                head, body = (pts[i].get("text", "") or "").strip(), ""
            lcol = GOLD if is_bot else ACCENT2
            innerx = x + int(w * 0.06)
            innerw = w - int(w * 0.12)
            add_text(slide, innerx, pyr + int(panel_h * 0.12), innerw, int(panel_h * 0.32),
                     [(head, 19, lcol, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            bsz = SZ_BODY
            bh = int(panel_h * 0.44)
            while bsz > 11 and _lines_at(body, bsz, innerw) * int(bsz * 1.35 * _EMU_PER_PT) > bh:
                bsz -= 1
            add_text(slide, innerx, pyr + int(panel_h * 0.5), innerw, int(panel_h * 0.44),
                     [(body, bsz, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)
        by = y + panel_h + gap
        aw = max(int(w * 0.035), 120000)
        ah = gap + int(badge * 0.16)
        try:
            da = slide.shapes.add_shape(MSO_SHAPE.DOWN_ARROW, Emu(cx - aw // 2), Emu(y + panel_h), Emu(aw), Emu(ah))
            _shape_fill(da, ACCENT2)
            da.line.fill.background()
            da.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        try:
            ua = slide.shapes.add_shape(MSO_SHAPE.UP_ARROW, Emu(cx - aw // 2), Emu(by + badge - int(badge * 0.16)), Emu(aw), Emu(ah))
            _shape_fill(ua, GOLD)
            ua.line.fill.background()
            ua.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        try:
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx - badge // 2), Emu(by), Emu(badge), Emu(badge))
            _shape_fill(ov, NAVY_HI if not LIGHT else CARD_BORDER)
            ov.line.color.rgb = _hex(GOLD)
            ov.line.width = Pt(2)
            ov.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        fsz = max(12, int(badge / _EMU_PER_PT * 0.3))
        add_text(slide, cx - badge // 2, by, badge, badge, [("焦点", fsz, GOLD, True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_comparetable(slide, points, x, y, w, h):
        """对照表（comparison table）：一张斑马纹对照表——首行表头（对比项 ｜ 方案一 ｜ 方案二），其下每行一个
        对比维度，左右两列分列两方在该维度上的表现。每条「维度：左值 ｜ 右值」——冒号前作维度名，冒号后按 ｜ / │ /
        vs / ／ 切成左右两格（切不出就整段落在左格）。给"逐项对照 / 参数对比 / 配置对比 / 特性对照"类内容做**表格化**
        对比（比双栏更精确对齐、比原生表格更有主题描边）。行底纹交替、维度名鎏金加粗；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        rows = n + 1
        row_h = min(h // rows, int(h * 0.16))
        band_h = row_h * rows
        y0 = y + (h - band_h) // 2
        c0 = int(w * 0.32)
        c1 = (w - c0) // 2
        c2 = w - c0 - c1
        cols_x = (x, x + c0, x + c0 + c1)
        cols_w = (c0, c1, c2)
        heads = ("对比项", "方案一", "方案二")
        try:
            hb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(x), Emu(y0), Emu(w), Emu(row_h))
            _shape_fill(hb, GOLD)
            hb.line.fill.background()
            hb.shadow.inherit = False
            try:
                hb.adjustments[0] = 0.06
            except Exception:  # noqa: BLE001
                pass
        except Exception:  # noqa: BLE001
            pass
        for c in range(3):
            add_text(slide, cols_x[c] + int(cols_w[c] * 0.06), y0, cols_w[c] - int(cols_w[c] * 0.1), row_h,
                     [(heads[c], 15, _ink_for(GOLD), True)],
                     align=(PP_ALIGN.LEFT if c == 0 else PP_ALIGN.CENTER), anchor=MSO_ANCHOR.MIDDLE, tight=True)
        for i, p in enumerate(pts):
            ry = y0 + (i + 1) * row_h
            if i % 2 == 1:
                add_bar(slide, x, ry, w, row_h, CARD_BORDER if LIGHT else NAVY_HI)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            parts = re.split(r"[｜│\|／/]", body)
            if len(parts) < 2:
                parts = re.split(r"vs|VS|Vs", body)
            parts = [s.strip() for s in parts if s.strip()]
            left = parts[0] if parts else body
            right = parts[1] if len(parts) > 1 else ""
            cells = (head, left, right)
            for c in range(3):
                tw = cols_w[c] - int(cols_w[c] * 0.12)
                tx = cols_x[c] + int(cols_w[c] * 0.06)
                col = GOLD if c == 0 else (MUTED if LIGHT else CREAM)
                fsz = 14
                while fsz > 10 and _lines_at(cells[c], fsz, tw) * int(fsz * 1.25 * _EMU_PER_PT) > row_h:
                    fsz -= 1
                add_text(slide, tx, ry, tw, row_h, [(cells[c], fsz, col, c == 0)],
                         align=(PP_ALIGN.LEFT if c == 0 else PP_ALIGN.CENTER), anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_choicecards(slide, points, x, y, w, h):
        """抉择卡（choice cards）：2~3 张并排"选项卡"，各带一枚字母圆徽（A / B / C）、选项标题、一句要点，
        以及卡底一枚"推荐 / 备选"结论标签——像一份帮你拍板的备选清单。含"推荐 / 首选 / 最佳 / 建议 / 优选"字样的
        那张亮起鎏金"推荐"标签 + 描边加重（视线落点），其余为沉静"备选"。给"二选一 / 多选一 / 选型建议 / 方案抉择"
        类内容做**决策导向**呈现——与价目表式方案对比（逐项功能）不同，这是**带结论的选项卡**。每张「标签：说明」
        拆成标题 + 要点。圆徽(oval)/ 标签创建异常优雅退化、绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:3]
        n = max(1, len(pts))
        gap = int(w * 0.04)
        cw = (w - gap * (n - 1)) // n
        ph = int(h * 0.86)
        py = y + (h - ph) // 2
        letters = "ABCDEF"
        bd = min(int(cw * 0.24), int(ph * 0.22), 760000)
        tag_h = int(ph * 0.14)
        for i in range(n):
            p = pts[i]
            cx0 = x + i * (cw + gap)
            full = p.get("text", "") or ""
            rec = bool(re.search(r"推荐|首选|最佳|建议|优选|力荐|上上", full))
            panel = add_card_panel(slide, cx0, py, cw, ph, border=True, alpha=(96 if rec else 90), radius=0.06)
            if rec:
                try:
                    panel.line.color.rgb = _hex(GOLD)
                    panel.line.width = Pt(1.9)
                except Exception:  # noqa: BLE001
                    pass
            bx = cx0 + (cw - bd) // 2
            by = py + int(ph * 0.07)
            bcol = GOLD if rec else (CHART_NEUTRAL if not LIGHT else CARD_BORDER)
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(bx), Emu(by), Emu(bd), Emu(bd))
                _shape_fill(ov, bcol)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            lsz = max(16, int(bd / _EMU_PER_PT * 0.44))
            add_text(slide, bx, by, bd, bd, [(letters[i], lsz, _ink_for(bcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(full)
            if not head:
                head, body = full.strip(), ""
            innerx = cx0 + int(cw * 0.08)
            innerw = cw - int(cw * 0.16)
            ty = by + bd + int(ph * 0.04)
            add_text(slide, innerx, ty, innerw, int(ph * 0.16),
                     [(head, 17, (GOLD if rec else TEXT_LIGHT), True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=2)
            ty2 = ty + int(ph * 0.17)
            bh = py + ph - ty2 - tag_h - int(ph * 0.06)
            bsz = SZ_BODY
            while bsz > 11 and _lines_at(body, bsz, innerw) * int(bsz * 1.4 * _EMU_PER_PT) > bh:
                bsz -= 1
            add_text(slide, innerx, ty2, innerw, bh, [(body, bsz, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP)
            tag = "推荐" if rec else "备选"
            tcol = GOLD if rec else (CARD_BORDER if LIGHT else NAVY_HI)
            tagw = int(cw * 0.5)
            tagx = cx0 + (cw - tagw) // 2
            tagy = py + ph - tag_h - int(ph * 0.04)
            try:
                tb = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(tagx), Emu(tagy), Emu(tagw), Emu(tag_h))
                _shape_fill(tb, tcol)
                tb.line.fill.background()
                tb.shadow.inherit = False
                try:
                    tb.adjustments[0] = 0.5
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, tagx, tagy, tagw, tag_h, [(tag, 13, _ink_for(tcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_tiercompare(slide, points, x, y, w, h):
        """分级对比（tier ranking）：2~5 条通栏色带自上而下逐级排开——顶层最醒目（鎏金），往下依次转沉静，
        每条左端一枚名次圆徽（1 / 2 / 3…）＋ 级别标题 ＋ 说明，像一张从高到低的"段位 / 档位"榜。给"分级 / 分档 /
        段位 / 等级 / 梯队 / 第一梯队第二梯队"类内容做**层级排序对比**——与金字塔（梯形收窄）、阶梯（登高台阶）
        都不同，这是**通栏色带的分级榜**。「标签：说明」拆成级别名 + 说明。圆徽(oval)/ 色带创建异常优雅退化、绝不崩；
        文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:5]
        n = max(1, len(pts))
        gap = int(h * 0.035)
        band_h = (h - gap * (n - 1)) // n
        band_h = min(band_h, int(h * 0.26))
        total = band_h * n + gap * (n - 1)
        y0 = y + (h - total) // 2
        od = min(int(band_h * 0.6), int(w * 0.06), 560000)
        for i, p in enumerate(pts):
            ry = y0 + i * (band_h + gap)
            emph = GOLD if i == 0 else (ACCENT2 if i == 1 else (CHART_NEUTRAL if not LIGHT else CARD_BORDER))
            add_card_panel(slide, x, ry, w, band_h, border=True, alpha=(96 if i == 0 else 90), radius=0.06)
            add_bar(slide, x, ry, max(int(w * 0.01), 34000), band_h, emph)
            ox = x + int(w * 0.03)
            oy = ry + (band_h - od) // 2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ox), Emu(oy), Emu(od), Emu(od))
                _shape_fill(ov, emph)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            osz = max(14, int(od / _EMU_PER_PT * 0.44))
            add_text(slide, ox, oy, od, od, [(str(i + 1), osz, _ink_for(emph), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            tx = ox + od + int(w * 0.03)
            tw = x + w - tx - int(w * 0.03)
            if body:
                lsz = 17
                while lsz > 12 and _lines_at(head, lsz, tw) > 1:
                    lsz -= 1
                add_text(slide, tx, ry + int(band_h * 0.14), tw, int(band_h * 0.4),
                         [(head, lsz, (GOLD if i == 0 else TEXT_LIGHT), True)], align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)
                bsz = 14
                while bsz > 10 and _lines_at(body, bsz, tw) * int(bsz * 1.25 * _EMU_PER_PT) > int(band_h * 0.42):
                    bsz -= 1
                add_text(slide, tx, ry + int(band_h * 0.52), tw, int(band_h * 0.42),
                         [(body, bsz, (MUTED if LIGHT else CREAM), False)], align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP)
            else:
                lsz = 18
                while lsz > 12 and _lines_at(head, lsz, tw) * int(lsz * 1.3 * _EMU_PER_PT) > band_h - int(band_h * 0.2):
                    lsz -= 1
                add_text(slide, tx, ry, tw, band_h, [(head, lsz, (GOLD if i == 0 else TEXT_LIGHT), True)],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, name=_verbatim_name(p, head))

    def render_spectrum(slide, points, x, y, w, h):
        """谱系定位（spectrum positioning）：一条横贯左右的鎏金坐标轴，2~6 个节点圆按次序均匀落在轴上，
        上下交替引出"标签 + 说明"——把若干选项 / 阶段沿一条连续谱（低→高、轻→重、入门→精通…）依次定位。
        给"连续谱 / 光谱 / 区间定位 / 由浅入深 / 程度递进"类内容做**一维定位**呈现——与时间线（先后步骤）、
        阶梯（登高）都不同，是**沿轴排布的程度谱**。「标签：说明」拆成标签 + 说明。轴 / 节点圆(oval)创建异常优雅退化、
        绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        axis_y = y + h // 2
        axis_h = max(int(h * 0.02), 42000)
        m = int(w * 0.06)
        ax0 = x + m
        aw = (x + w - m) - ax0
        add_bar(slide, ax0, axis_y - axis_h // 2, aw, axis_h, GOLD)
        dot = min(int(w * 0.045), int(h * 0.13), 480000)
        for i, p in enumerate(pts):
            frac = (i / (n - 1)) if n > 1 else 0.5
            mx = ax0 + int(aw * frac)
            up = (i % 2 == 0)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            ox = mx - dot // 2
            oy = axis_y - dot // 2
            ncol = GOLD if (i % 2 == 0) else ACCENT2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ox), Emu(oy), Emu(dot), Emu(dot))
                _shape_fill(ov, ncol)
                ov.line.color.rgb = _hex(NAVY if LIGHT else CREAM)
                ov.line.width = Pt(1)
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            osz = max(11, int(dot / _EMU_PER_PT * 0.4))
            add_text(slide, ox, oy, dot, dot, [(str(i + 1), osz, _ink_for(ncol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            lw = int(w / n * 0.92)
            lx = max(x, min(mx - lw // 2, x + w - lw))
            lab_h = int(h * 0.3)
            if up:
                ly = oy - int(h * 0.02) - lab_h
                anchor = MSO_ANCHOR.BOTTOM
            else:
                ly = oy + dot + int(h * 0.02)
                anchor = MSO_ANCHOR.TOP
            runs = [(head, 14, GOLD, True)]
            if body:
                runs.append((body, 12, (MUTED if LIGHT else CREAM), False))
            add_text(slide, lx, ly, lw, lab_h, runs, align=PP_ALIGN.CENTER, anchor=anchor, space_after=2)

    def render_tradeoff(slide, points, x, y, w, h):
        """取舍权衡（trade-off）：逐行"有得必有失"——每行左侧一枚鎏金"获得"卡、右侧一枚铜橙"代价"卡，正中一枚
        小菱形作取舍轴，一眼看清每个选择"换来什么、付出什么"。给"取舍 / 得失 / 有得有失 / 权衡利弊 / 鱼与熊掌"类
        逐条内容——与利弊清单（一物两栏总览）不同，这是**逐条配对的得失账**。每条「获得：代价」按冒号拆左右（拆不出
        则整段作"获得"）。卡片 / 菱形(diamond)创建异常优雅退化、绝不崩；文字自适应缩字号绝不溢出；深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        head_h = int(h * 0.1)
        gap = int(h * 0.04)
        avail = h - head_h - int(h * 0.02)
        row_h = min((avail - gap * (n - 1)) // n, int(h * 0.24))
        piv = min(int(w * 0.05), row_h, 420000)
        chip_w = (w - piv - int(w * 0.03)) // 2
        y0 = y + head_h + int(h * 0.02)
        # ★ 渲染层兜底（用户 2026-07-30 真机：slide13 右列空框架）：**所有条目都有冒号**才显示"获得/代价"双标题；
        #   只要有一条没冒号 → 标题只显示"获得"（不显示"代价"）——与下面「没冒号不生成代价卡」同一兜底口径。
        _has_cost = all(_label_split(p.get("text", ""))[1] for p in pts if isinstance(p, dict))
        add_text(slide, x, y, chip_w, head_h, [("获得", 15, GOLD, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        if _has_cost:
            add_text(slide, x + w - chip_w, y, chip_w, head_h, [("代价", 15, ACCENT2, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        edge = max(int(w * 0.008), 28000)
        for i, p in enumerate(pts):
            ry = y0 + i * (row_h + gap)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            gain, cost = head, body
            # ★ 渲染层兜底（用户 2026-07-30 真机：slide13 右列空框架）：cost 为空（没冒号）时**不生成代价卡**——
            #   整行只显示"获得"卡（占满整行），绝不再生成"右列空框架"的畸形页。触发条件已加严（`_pair_ct == n`），
            #   但万一 fits 漏了（比如 AI 生成的内容里有的条目有冒号、有的没冒号）这层兜底能接住。
            if not cost:
                # 没冒号 → 整行只显示"获得"卡（占满整行、不生成代价卡、不生成菱形）——背景 + 左侧金条 + 文本齐全
                gp = add_card_panel(slide, x, ry, w, row_h, border=True, alpha=92, radius=0.1)
                try:
                    gp.line.color.rgb = _hex(GOLD)
                except Exception:  # noqa: BLE001
                    pass
                add_bar(slide, x, ry, edge, row_h, GOLD)
                gtx_full = x + edge + int(w * 0.04)
                gtw_full = x + w - gtx_full - int(w * 0.03)
                gsz_full = SZ_BODY
                while gsz_full > 11 and _lines_at(gain, gsz_full, gtw_full) * int(gsz_full * 1.3 * _EMU_PER_PT) > row_h - int(row_h * 0.2):
                    gsz_full -= 1
                add_text(slide, gtx_full, ry, gtw_full, row_h, [(gain, gsz_full, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2)
                continue  # 跳过代价卡 + 菱形（不生成）
            gp = add_card_panel(slide, x, ry, chip_w, row_h, border=True, alpha=92, radius=0.1)
            try:
                gp.line.color.rgb = _hex(GOLD)
            except Exception:  # noqa: BLE001
                pass
            add_bar(slide, x, ry, edge, row_h, GOLD)
            gtx = x + edge + int(chip_w * 0.05)
            gtw = x + chip_w - gtx - int(chip_w * 0.04)
            gsz = SZ_BODY
            while gsz > 11 and _lines_at(gain, gsz, gtw) * int(gsz * 1.3 * _EMU_PER_PT) > row_h - int(row_h * 0.2):
                gsz -= 1
            add_text(slide, gtx, ry, gtw, row_h, [(gain, gsz, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2)
            gutter_x = x + chip_w
            gutter_w = w - 2 * chip_w
            dmx = gutter_x + (gutter_w - piv) // 2
            dmy = ry + (row_h - piv) // 2
            try:
                dm = slide.shapes.add_shape(MSO_SHAPE.DIAMOND, Emu(dmx), Emu(dmy), Emu(piv), Emu(piv))
                _shape_fill(dm, NAVY_HI if not LIGHT else CARD_BORDER)
                dm.line.color.rgb = _hex(GOLD)
                dm.line.width = Pt(1)
                dm.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            rx = x + w - chip_w
            cpp = add_card_panel(slide, rx, ry, chip_w, row_h, border=True, alpha=88, radius=0.1)
            try:
                cpp.line.color.rgb = _hex(ACCENT2)
            except Exception:  # noqa: BLE001
                pass
            add_bar(slide, rx + chip_w - edge, ry, edge, row_h, ACCENT2)
            ctx = rx + int(chip_w * 0.05)
            ctw = rx + chip_w - edge - ctx - int(chip_w * 0.04)
            csz = SZ_BODY
            while csz > 11 and _lines_at(cost, csz, ctw) * int(csz * 1.3 * _EMU_PER_PT) > row_h - int(row_h * 0.2):
                csz -= 1
            add_text(slide, ctx, ry, ctw, row_h, [(cost, csz, (MUTED if LIGHT else CREAM), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=2)

    def _conn(slide, sx, sy, ex, ey, col, wpt=1.5, arrow=False):
        """版心内画一条**直线连接符**（reverse-read 安全：pptlayout 认直连 + flipH/flipV → 前端 SVG line 1:1 还原）——
        流程 / 结构图的骨架线（脊线、分支、网状连边、鱼刺）统一走这里；可选末端三角箭头（<a:tailEnd>）指明走向。
        接口差异 / 创建异常一律优雅退化（返回 None、不画线），绝不崩。"""
        try:
            from pptx.enum.shapes import MSO_CONNECTOR
            ln = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Emu(int(sx)), Emu(int(sy)), Emu(int(ex)), Emu(int(ey)))
            ln.line.color.rgb = _hex(col)
            ln.line.width = Pt(wpt)
            ln.shadow.inherit = False
            if arrow:
                try:
                    lnel = ln.line._get_or_add_ln()
                    lnel.append(lnel.makeelement(qn("a:tailEnd"), {"type": "triangle", "w": "med", "len": "med"}))
                except Exception:  # noqa: BLE001
                    pass
            return ln
        except Exception:  # noqa: BLE001
            return None

    def render_snake(slide, points, x, y, w, h):
        """蛇形流程（snake / 回环折返）：步骤卡按行蛇形折返排布（首行左→右、次行右→左…），行内箭头顺连、行末竖向箭头
        折到下一行——步骤较多（3~8 步）时比单排时间线更省空间又清楚保留顺序。每卡＝序号圆牌 + 「标签：说明」头正文，
        卡与卡之间连接符带三角箭头指走向。绘制异常优雅退化、文字自适应绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:8]
        n = max(1, len(pts))
        cols = 2 if n <= 4 else 3
        rows = (n + cols - 1) // cols
        gx = int(w * 0.05)
        gy = int(h * 0.12)
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        _sep = re.compile(r"[、，,;；/／\n]+")
        badge = min(int(ch * 0.34), int(cw * 0.16), 540000)
        centers = []
        for idx in range(n):
            r = idx // cols
            cir = idx % cols
            c = cir if (r % 2 == 0) else (cols - 1 - cir)   # 偶行左→右、奇行右→左（蛇形）
            centers.append((x + c * (cw + gx), y + r * (ch + gy), r, c))
        for idx in range(n - 1):                            # 连接符先画（卡片压上层）
            cx0, cy0, r0, c0 = centers[idx]
            cx1, cy1, r1, c1 = centers[idx + 1]
            if r0 == r1:
                if c1 > c0:
                    _conn(slide, cx0 + cw, cy0 + ch // 2, cx1, cy1 + ch // 2, GOLD, 1.6, True)
                else:
                    _conn(slide, cx0, cy0 + ch // 2, cx1 + cw, cy1 + ch // 2, GOLD, 1.6, True)
            else:
                _conn(slide, cx0 + cw // 2, cy0 + ch, cx1 + cw // 2, cy1, GOLD, 1.6, True)
        for idx, (cx, cy, r, c) in enumerate(centers):
            p = pts[idx]
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=94, radius=0.08)
            bx0 = cx + int(cw * 0.05)
            by0 = cy + (ch - badge) // 2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(bx0), Emu(by0), Emu(badge), Emu(badge))
                _shape_fill(ov, GOLD)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, bx0, by0, badge, badge, [(str(idx + 1), max(13, int(badge / _EMU_PER_PT * 0.5)), _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            tx = bx0 + badge + int(cw * 0.05)
            tw = cx + cw - tx - int(cw * 0.05)
            hsz = SZ_BODY
            while hsz > 12 and _lines_at(head, hsz, tw) > 2:
                hsz -= 1
            runs = [(head, hsz, (NAVY if LIGHT else "FFFFFF"), True)]
            if body:
                feats = [s.strip() for s in _sep.split(body) if s.strip()]
                bsz = max(11, hsz - 3)
                for f in feats[:3]:
                    runs.append(("· " + f, bsz, (MUTED if LIGHT else CREAM), False))
            add_text(slide, tx, cy + int(ch * 0.08), tw, ch - int(ch * 0.16), runs,
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=4)

    def render_swimlane(slide, points, x, y, w, h):
        """泳道流程（swimlane）：每条要点＝一条横向泳道（左侧圆角标签牌＝角色 / 阶段名），泳道内把「说明」按顿号 / 斜杠
        切成一串步骤小卡、用箭头顺连＝该角色手上的活按序流转——给"跨角色协作 / 多阶段并行推进"这类**按泳道分派**流程
        做呈现（与单链时间线、纵向层级都不同）。泳道底纹交替便于区分；步骤卡自适应缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        lane_h = h // n
        pad = int(lane_h * 0.12)
        label_w = int(w * 0.2)
        _sep = re.compile(r"[、，,;；/／\n]+")
        for i in range(n):
            p = pts[i]
            ly = y + i * lane_h
            lh = lane_h - pad
            add_bar(slide, x, ly, w, lh, (CARD_FILL if (i % 2 == 0) else (CARD_BORDER if LIGHT else NAVY_HI)))
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            lane_col = GOLD if i == 0 else ACCENT2
            try:
                chip = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(x), Emu(ly), Emu(label_w), Emu(lh))
                _shape_fill(chip, lane_col)
                chip.line.fill.background()
                chip.shadow.inherit = False
                try:
                    chip.adjustments[0] = 0.08
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            lsz = SZ_BODY
            while lsz > 12 and _lines_at(head, lsz, label_w - int(w * 0.03)) > 2:
                lsz -= 1
            add_text(slide, x + int(w * 0.01), ly, label_w - int(w * 0.02), lh, [(head, lsz, _ink_for(lane_col), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            steps = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            if not steps and body:
                steps = [body]
            if not steps:
                continue
            m = min(len(steps), 4)
            sx0 = x + label_w + int(w * 0.02)
            zone_w = x + w - sx0
            arrow_w = int(zone_w * 0.05)
            sw = (zone_w - arrow_w * (m - 1)) // m
            ssz = SZ_BODY
            while ssz > 11 and any(_lines_at(s, ssz, sw - int(sw * 0.12)) * int(ssz * 1.3 * _EMU_PER_PT) > lh for s in steps[:m]):
                ssz -= 1
            for j in range(m):
                stx = sx0 + j * (sw + arrow_w)
                add_card_panel(slide, stx, ly, sw, lh, border=True, alpha=96, radius=0.08)
                add_text(slide, stx + int(sw * 0.06), ly, sw - int(sw * 0.12), lh, [(steps[j], ssz, (NAVY if LIGHT else "FFFFFF"), False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
                if j < m - 1:
                    _conn(slide, stx + sw, ly + lh // 2, stx + sw + arrow_w, ly + lh // 2, GOLD, 1.5, True)

    def render_fishbone(slide, points, x, y, w, h):
        """鱼骨图 / 因果图（fishbone / Ishikawa）：一条水平主脊线指向右端「结果」箭头牌，主因沿脊线上下交替斜插进来
        ＝各因素如何汇聚成结果——给"根因分析 / 多因一果 / 问题拆解"这类**因果归纳**做呈现。斜向鱼刺用连接符（reverse-read
        安全），因素卡挂在刺端；长说明落底部图例不丢数据。绘制异常优雅退化、文字自适应绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        h = _reserve_legend(slide, pts, x, y, w, h)
        head_w = int(w * 0.16)
        spine_y = y + h // 2
        spine_x0 = x
        spine_x1 = x + w - head_w - int(w * 0.01)
        _conn(slide, spine_x0, spine_y, spine_x1, spine_y, GOLD, 2.4, False)
        ah = int(h * 0.26)
        try:
            head = slide.shapes.add_shape(MSO_SHAPE.NOTCHED_RIGHT_ARROW, Emu(spine_x1), Emu(spine_y - ah // 2), Emu(head_w), Emu(ah))
            _shape_fill(head, GOLD)
            head.line.fill.background()
            head.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        add_text(slide, spine_x1, spine_y - ah // 2, head_w, ah, [("结果", 16, _ink_for(GOLD), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        zone_w = spine_x1 - spine_x0 - int(w * 0.04)
        per = zone_w / max(1, n)
        cw = int(per * 0.82)
        chh = int(h * 0.2)
        for i in range(n):
            p = pts[i]
            up = (i % 2 == 0)
            attach_x = int(spine_x0 + per * (i + 0.5))
            card_x = attach_x - cw // 2
            if up:
                card_y = y + int(h * 0.06)
                _conn(slide, card_x + cw // 2, card_y + chh, attach_x, spine_y, ACCENT2, 1.5, False)
            else:
                card_y = y + h - int(h * 0.06) - chh
                _conn(slide, card_x + cw // 2, card_y, attach_x, spine_y, ACCENT2, 1.5, False)
            add_card_panel(slide, card_x, card_y, cw, chh, border=True, alpha=95, radius=0.1)
            _it = _diagram_item(p, i)
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            fsz, lab = _fit_label(lab, cw - int(cw * 0.12), chh - int(chh * 0.2), fmax=SZ_BODY, fmin=11)
            add_text(slide, card_x + int(cw * 0.06), card_y, cw - int(cw * 0.12), chh, [(lab, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_pipeline(slide, points, x, y, w, h):
        """流水线（pipeline）：一根横贯版心的圆角「管道」，等距嵌入若干阀门节点（强调色实心圆 + 序号），每个节点下方
        标注「标签：说明」＝物料 / 数据在管道里一站站被加工流过——给"数据管线 / 生产流水线 / 处理链路"这类**连续贯通**
        流程做呈现（区别于分立步骤卡的时间线，强调"不断流"）。节点圆缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        pipe_h = int(h * 0.2)
        pipe_y = y + int(h * 0.24)
        pcp = add_card_panel(slide, x, pipe_y, w, pipe_h, border=True, alpha=90, radius=0.5)
        try:
            pcp.line.color.rgb = _hex(GOLD)
            pcp.line.width = Pt(1.5)
        except Exception:  # noqa: BLE001
            pass
        node = min(int(pipe_h * 1.15), int(w / n * 0.5), 900000)
        per = w / n
        for i in range(n):
            p = pts[i]
            ncx = int(x + per * (i + 0.5))
            ncy = pipe_y + pipe_h // 2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ncx - node // 2), Emu(ncy - node // 2), Emu(node), Emu(node))
                _shape_fill(ov, GOLD if (i == 0 or i == n - 1) else ACCENT2)
                ov.line.color.rgb = _hex("FFFFFF" if not LIGHT else CARD_BORDER)
                ov.line.width = Pt(1.5)
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, ncx - node // 2, ncy - node // 2, node, node, [(str(i + 1), max(13, int(node / _EMU_PER_PT * 0.42)), "FFFFFF", True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            lx = int(ncx - per * 0.46)
            lw = int(per * 0.92)
            lyl = pipe_y + pipe_h + int(h * 0.06)
            lhl = y + h - lyl
            runs = [(head, max(12, SZ_BODY - 1), (NAVY if LIGHT else "FFFFFF"), True)]
            if body:
                runs.append((body, max(10, SZ_BODY - 4), (MUTED if LIGHT else CREAM), False))
            add_text(slide, lx, lyl, lw, lhl, runs, align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=3)

    def render_layers(slide, points, x, y, w, h):
        """分层架构（layered stack）：自上而下若干**紧贴**的通栏色带，每层左端一枚色标 + 「标签：说明」＝系统层层堆叠
        （顶层强调色、往下渐沉）——给"技术架构分层 / 协议栈 / 能力层级"这类**上下叠层**结构做呈现（层与层贴合无缝隙，
        区别于有间距带名次奖牌的分级对比）。每层文字自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        band_h = h // n
        chip_w = int(w * 0.02)
        _sep = re.compile(r"[、，,;；/／\n]+")
        def _blend(a, b, t):
            a, b = a.lstrip("#"), b.lstrip("#")
            return "".join("%02X" % round(int(a[i:i + 2], 16) * (1 - t) + int(b[i:i + 2], 16) * t) for i in (0, 2, 4))
        for i in range(n):
            p = pts[i]
            ly = y + i * band_h
            t = i / max(1, n - 1)
            band_col = _blend(GOLD, ACCENT2, t)
            add_bar(slide, x, ly, w, band_h, (CARD_FILL if i % 2 == 0 else (CARD_BORDER if LIGHT else NAVY_HI)))
            add_bar(slide, x, ly, chip_w, band_h, band_col)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            tx = x + chip_w + int(w * 0.03)
            tw = x + w - tx - int(w * 0.03)
            hsz = SZ_BODY + 1
            while hsz > 12 and _lines_at(head, hsz, tw) > 1:
                hsz -= 1
            if body:
                feats = [s.strip() for s in _sep.split(body) if s.strip()]
                runs = [[(head + "   ", hsz, (NAVY if LIGHT else "FFFFFF"), True), ("｜ " + "   ·   ".join(feats[:4]), max(11, hsz - 4), (MUTED if LIGHT else CREAM), False)]]
            else:
                runs = [(head, hsz, (NAVY if LIGHT else "FFFFFF"), True)]
            add_text(slide, tx, ly, tw, band_h, runs, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_gridmatrix(slide, points, x, y, w, h):
        """网格矩阵（grid matrix）：把 4~9 条要点铺成整齐的 2~3 列磁贴阵，每格＝序号圆点 + 「标签：说明」，纯文字无图标、
        排布均衡＝一屏并览多个并列条目——给"能力清单 / 模块总览 / 检查项"这类**平铺并列、无先后**内容做规整呈现（区别于
        带语义图标的图标宫格、带象限意义的四象限）。每格文字自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:9]
        n = max(1, len(pts))
        cols = 2 if n <= 4 else 3
        rows = (n + cols - 1) // cols
        gx = int(w * 0.03)
        gy = int(h * 0.06)
        cw = (w - gx * (cols - 1)) // cols
        ch = (h - gy * (rows - 1)) // rows
        dot = min(int(ch * 0.3), int(cw * 0.12), 460000)
        _sep = re.compile(r"[、，,;；/／\n]+")
        for i in range(n):
            p = pts[i]
            r, c = i // cols, i % cols
            cx = x + c * (cw + gx)
            cy = y + r * (ch + gy)
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=94, radius=0.08)
            add_bar(slide, cx, cy, cw, max(1, int(ch * 0.02)), GOLD)
            bx0 = cx + int(cw * 0.05)
            by0 = cy + int(ch * 0.08)
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(bx0), Emu(by0), Emu(dot), Emu(dot))
                _shape_fill(ov, ACCENT2)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, bx0, by0, dot, dot, [(str(i + 1), max(11, int(dot / _EMU_PER_PT * 0.5)), _ink_for(ACCENT2), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            tx = bx0 + dot + int(cw * 0.05)
            tw = cx + cw - tx - int(cw * 0.05)
            hsz = SZ_BODY
            while hsz > 12 and _lines_at(head, hsz, tw) > 2:
                hsz -= 1
            add_text(slide, tx, by0, tw, dot, [(head, hsz, (NAVY if LIGHT else "FFFFFF"), True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            if body:
                byb = by0 + dot + int(ch * 0.06)
                bhb = cy + ch - byb - int(ch * 0.06)
                feats = [s.strip() for s in _sep.split(body) if s.strip()]
                bsz = max(10, SZ_BODY - 3)
                bruns = [("· " + f, bsz, (MUTED if LIGHT else CREAM), False) for f in feats[:3]]
                while bsz > 9 and len(bruns) * int(bsz * 1.6 * _EMU_PER_PT) > bhb:
                    bsz -= 1
                    bruns = [("· " + f, bsz, (MUTED if LIGHT else CREAM), False) for f in feats[:3]]
                add_text(slide, cx + int(cw * 0.06), byb, cw - int(cw * 0.12), bhb, bruns, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=3)

    def render_mindmap(slide, points, x, y, w, h):
        """思维导图（mindmap）：版心中央一枚「核心」主题牌，分支卡左右两侧对称展开、各用连接符牵回中心＝由一个主题
        发散出多个分支——给"主题拆解 / 头脑风暴 / 知识地图"这类**中心发散**内容做呈现（区别于全指向中心的辐射、单向
        环流的循环）。分支卡挂短标签、长说明落底部图例不丢数据；文字自适应绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        h = _reserve_legend(slide, pts, x, y, w, h)
        cx, cy = x + w // 2, y + h // 2
        core_w, core_h = int(w * 0.2), int(h * 0.22)
        left = [i for i in range(n) if i % 2 == 1]
        right = [i for i in range(n) if i % 2 == 0]
        bw = int(w * 0.28)
        bh = int(h * 0.2)
        def _place(idxs, side):
            m = len(idxs)
            if not m:
                return
            for k, i in enumerate(idxs):
                p = pts[i]
                by = y + int(h * (0.1 + 0.8 * (k + 0.5) / m)) - bh // 2
                if side == "right":
                    bx = x + w - bw
                    ax = cx + core_w // 2
                    ex = bx
                else:
                    bx = x
                    ax = cx - core_w // 2
                    ex = bx + bw
                _conn(slide, ax, cy, ex, by + bh // 2, ACCENT2, 1.5, False)
                add_card_panel(slide, bx, by, bw, bh, border=True, alpha=95, radius=0.12)
                _it = _diagram_item(p, i)
                lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
                fsz, lab = _fit_label(lab, bw - int(bw * 0.12), bh - int(bh * 0.2), fmax=SZ_BODY, fmin=11)
                add_text(slide, bx + int(bw * 0.06), by, bw - int(bw * 0.12), bh, [(lab, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        _place(right, "right")
        _place(left, "left")
        try:
            core = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(cx - core_w // 2), Emu(cy - core_h // 2), Emu(core_w), Emu(core_h))
            _shape_fill(core, GOLD)
            core.line.fill.background()
            core.shadow.inherit = False
            try:
                core.adjustments[0] = 0.18
            except Exception:  # noqa: BLE001
                pass
        except Exception:  # noqa: BLE001
            pass
        add_text(slide, cx - core_w // 2, cy - core_h // 2, core_w, core_h, [("核心", 17, _ink_for(GOLD), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_network(slide, points, x, y, w, h):
        """关系网络（network mesh）：节点沿一圈椭圆均布、**两两之间**全连边＝彼此交织的网状关系——给"利益相关方 /
        生态伙伴 / 系统组件互联"这类**多对多关联**做呈现（区别于单向环流的循环、全指向中心的辐射）。节点圆挂短标签、
        长说明落底部图例不丢数据；网边细淡不抢节点；文字自适应绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        import math
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        h = _reserve_legend(slide, pts, x, y, w, h)
        cx, cy = x + w // 2, y + h // 2
        nd = min(int(h * 0.26), int(w * 0.14), 1150000)
        Rx = max((w - nd) // 2 - int(nd * 0.4), int(w * 0.22))
        Ry = max((h - nd) // 2 - int(nd * 0.4), int(h * 0.2))
        angs = [-math.pi / 2 + i * (2 * math.pi / n) for i in range(n)]
        node = [(int(cx + Rx * math.cos(a)), int(cy + Ry * math.sin(a))) for a in angs]
        for i in range(n):                                  # 全网边（先画、节点压上层）
            for j in range(i + 1, n):
                _conn(slide, node[i][0], node[i][1], node[j][0], node[j][1], (CARD_BORDER if LIGHT else NAVY_HI), 1.0, False)
        for i, (sx, sy) in enumerate(node):
            p = pts[i]
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(sx - nd // 2), Emu(sy - nd // 2), Emu(nd), Emu(nd))
                _shape_fill(ov, GOLD if i == 0 else ACCENT2)
                ov.line.color.rgb = _hex("FFFFFF" if not LIGHT else CARD_BORDER)
                ov.line.width = Pt(1.4)
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            _it = _diagram_item(p, i)
            lab = (_it[0] if _it else (p.get("text", "") or "")).strip()
            tw, fsz, lab = _circle_text_fit(lab, nd)
            add_text(slide, sx - tw // 2, sy - nd // 2, tw, nd, [(lab, fsz, "FFFFFF", True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_phases(slide, points, x, y, w, h):
        """阶段推进（phases）：2~4 根阶段立柱并列，每柱顶部一枚上圆角「阶段 N」标头（+ 该阶段主题），柱身逐条列该阶段
        要做的事，柱与柱之间右向箭头推进＝项目分阶段向前走——给"分阶段实施 / 里程碑推进 / 路线分期"这类**成块推进**做
        呈现（区别于逐点单步的时间线、连续不断的流水线）。每柱文字自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        arrow_w = int(w * 0.05)
        cw = (w - arrow_w * (n - 1)) // n
        hdr_h = int(h * 0.16)
        _sep = re.compile(r"[、，,;；/／\n]+")
        for i in range(n):
            p = pts[i]
            cx = x + i * (cw + arrow_w)
            add_card_panel(slide, cx, y, cw, h, border=True, alpha=94, radius=0.06)
            hcol = GOLD if i == 0 else ACCENT2
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUND_2_SAME_RECTANGLE, Emu(cx), Emu(y), Emu(cw), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background()
                hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.14
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            head, body = _label_split(p.get("text", ""))
            title = "阶段 %d" % (i + 1)
            if head:
                title = "阶段 %d · %s" % (i + 1, head)
            hsz = 16
            while hsz > 12 and _lines_at(title, hsz, cw - int(cw * 0.1)) > 1:
                hsz -= 1
            add_text(slide, cx, y, cw, hdr_h, [(title, hsz, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            feats = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            if not feats and body:
                feats = [body]
            ty = y + hdr_h + int(h * 0.06)
            th = y + h - ty - int(h * 0.05)
            if feats:
                fsz = SZ_BODY
                while fsz > 11 and len(feats[:6]) * int(fsz * 1.9 * _EMU_PER_PT) > th:
                    fsz -= 1
                runs = [("· " + f, fsz, (MUTED if LIGHT else CREAM), False) for f in feats[:6]]
                add_text(slide, cx + int(cw * 0.08), ty, cw - int(cw * 0.14), th, runs, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=6)
            if i < n - 1:
                ay = y + h // 2 - int(h * 0.06)
                try:
                    ar = slide.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Emu(cx + cw), Emu(ay), Emu(arrow_w), Emu(int(h * 0.12)))
                    _shape_fill(ar, GOLD)
                    ar.line.fill.background()
                    ar.shadow.inherit = False
                except Exception:  # noqa: BLE001
                    pass

    def render_branch(slide, points, x, y, w, h):
        """分支决策（decision branch）：左侧一枚菱形「决策」判定节点，向右用带箭头的连接符分叉牵出 2~4 张结果卡＝一次
        判断导向不同走向——给"如果…则… / 条件分支 / 决策树一层"这类**判定分流**做呈现（区别于顺序流程、循环）。结果卡
        竖排右列、「标签：说明」头正文；文字自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        _sep = re.compile(r"[、，,;；/／\n]+")
        dia = min(int(h * 0.4), int(w * 0.22), 1900000)
        dx = x
        dy = y + (h - dia) // 2
        rx = x + int(w * 0.4)
        rw = x + w - rx
        gap = int(h * 0.06)
        rh = (h - gap * (n - 1)) // n
        for i in range(n):
            p = pts[i]
            ry = y + i * (rh + gap)
            _conn(slide, dx + dia, dy + dia // 2, rx, ry + rh // 2, GOLD, 1.6, True)
            add_card_panel(slide, rx, ry, rw, rh, border=True, alpha=95, radius=0.1)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            runs = [(head, SZ_BODY, (NAVY if LIGHT else "FFFFFF"), True)]
            if body:
                feats = [s.strip() for s in _sep.split(body) if s.strip()]
                runs.append(("· " + "   ·   ".join(feats[:3]), max(11, SZ_BODY - 3), (MUTED if LIGHT else CREAM), False))
            add_text(slide, rx + int(rw * 0.05), ry, rw - int(rw * 0.1), rh, runs, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=4)
        try:
            dm = slide.shapes.add_shape(MSO_SHAPE.DIAMOND, Emu(dx), Emu(dy), Emu(dia), Emu(dia))
            _shape_fill(dm, ACCENT2)
            dm.line.color.rgb = _hex(GOLD)
            dm.line.width = Pt(1.75)
            dm.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        add_text(slide, dx, dy, dia, dia, [("决策", 17, _ink_for(ACCENT2), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    # —— 叙述·收尾再扩充 10 种（用户 2026-07-11「叙述·收尾再加 10 种」）：讲故事、做促动、收口 ——
    #   全部 builder-local（缩进 4 空格、定义在 render_content_page 之前）、只用保真形状（椭圆/圆角矩/上圆角矩/
    #   矩形条/连接符）＝预览与导出分毫不差；文字一律自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。
    def render_cta(slide, points, x, y, w, h):
        """行动号召（CTA）：居中大号主张 + 若干支撑短句 + 底部一枚鎏金"按钮"胶囊（行动指令）——给"立即行动 /
        马上报名 / 联系我们开始"这类收尾**促动**页做呈现。文字自适应缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)]
        if not pts:
            return
        hh, hb = _label_split(pts[0].get("text", ""))
        headline = hh if (hh and not hb) else (pts[0].get("text", "") or "").strip()
        btn_txt, support = "", []
        if len(pts) >= 2:
            bh0, bb0 = _label_split(pts[-1].get("text", ""))
            btn_txt = bh0 if bh0 else (pts[-1].get("text", "") or "").strip()
            support = [_label_split((p.get("text", "") or "").strip()) for p in pts[1:-1]]
        hw = int(w * 0.86)
        hx = x + (w - hw) // 2
        hy, hth = y + int(h * 0.10), int(h * 0.30)
        fsz = 34
        while fsz > 18 and _lines_at(headline, fsz, hw) * int(fsz * 1.4 * _EMU_PER_PT) > hth:
            fsz -= 1
        add_text(slide, hx, hy, hw, hth, [(headline, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
        if support:
            runs = []
            for hd, bd in support:
                txt = (hd + "　" + bd).strip() if (hd and bd) else (hd or bd)
                if txt:
                    runs.append((txt, SZ_BODY, (MUTED if LIGHT else CREAM), False))
            if runs:
                add_text(slide, hx, y + int(h * 0.44), hw, int(h * 0.24), runs,
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=8)
        if btn_txt:
            bw2 = min(int(w * 0.52), max(int(w * 0.3), _disp_len(btn_txt) * 200000 + 760000))
            bx2 = x + (w - bw2) // 2
            by2, bhh = y + int(h * 0.74), int(h * 0.16)
            try:
                btn = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(bx2), Emu(by2), Emu(bw2), Emu(bhh))
                try:
                    btn.adjustments[0] = 0.5
                except Exception:  # noqa: BLE001
                    pass
                _shape_fill(btn, GOLD)
                btn.line.fill.background()
                btn.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            bfz = 18
            while bfz > 12 and _lines_at(btn_txt, bfz, bw2 - int(bw2 * 0.12)) > 1:
                bfz -= 1
            add_text(slide, bx2, by2, bw2, bhh, [(btn_txt, bfz, _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)

    def render_contact(slide, points, x, y, w, h):
        """联系方式（contact）：逐行"渠道 + 内容"联系信息，每行一枚小圆色标（渠道首字）+ 渠道名（加粗）+ 具体内容——
        给"联系我们 / 合作洽谈 / 售后渠道"这类收尾页做呈现。行数自适应、文字缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        gap = int(h * 0.04)
        rh = min(int(h * 0.2), (h - gap * (n - 1)) // n)
        total = rh * n + gap * (n - 1)
        oy = y + (h - total) // 2
        chip = min(int(rh * 0.62), 620000)
        for i in range(n):
            p = pts[i]
            ry = oy + i * (rh + gap)
            add_card_panel(slide, x, ry, w, rh, border=True, alpha=92, radius=0.12)
            col = GOLD if i % 2 == 0 else ACCENT2
            cy2 = ry + (rh - chip) // 2
            cx2 = x + int(w * 0.03)
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(cx2), Emu(cy2), Emu(chip), Emu(chip))
                _shape_fill(ov, col)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            add_text(slide, cx2, cy2, chip, chip, [((head[:1] if head else "·"), max(12, int(chip / _EMU_PER_PT * 0.5)), _ink_for(col), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            tx = cx2 + chip + int(w * 0.03)
            tw = x + w - tx - int(w * 0.04)
            runs = [(head, SZ_BODY, (NAVY if LIGHT else "FFFFFF"), True)]
            if body:
                runs.append((body, max(12, SZ_BODY - 2), (MUTED if LIGHT else CREAM), False))
            add_text(slide, tx, ry, tw, rh, runs, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=3)

    def render_recap(slide, points, x, y, w, h):
        """要点回顾（recap）：收尾前把全篇关键结论逐条收拢，每条左侧竖金线 + 鎏金序号圆 + 结论文字＝收束小结——
        给"内容回顾 / 关键结论 / 一图看懂"这类小结页做呈现。行数自适应、文字缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        gap = int(h * 0.035)
        rh = min(int(h * 0.19), (h - gap * (n - 1)) // n)
        total = rh * n + gap * (n - 1)
        oy = y + (h - total) // 2
        dia = min(int(rh * 0.6), 560000)
        for i in range(n):
            p = pts[i]
            ry = oy + i * (rh + gap)
            add_card_panel(slide, x, ry, w, rh, border=(not LIGHT), alpha=90, radius=0.08)
            add_bar(slide, x, ry, int(w * 0.012), rh, GOLD)
            dcx = x + int(w * 0.03)
            dcy = ry + (rh - dia) // 2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(dcx), Emu(dcy), Emu(dia), Emu(dia))
                _shape_fill(ov, GOLD)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, dcx, dcy, dia, dia, [(str(i + 1), max(13, int(dia / _EMU_PER_PT * 0.5)), _ink_for(GOLD), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            onetxt = (head + "　" + body) if (head and body) else (head or body or (p.get("text", "") or "").strip())
            tx = dcx + dia + int(w * 0.028)
            tw = x + w - tx - int(w * 0.03)
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(onetxt, fsz, tw) * int(fsz * 1.4 * _EMU_PER_PT) > rh:
                fsz -= 1
            add_text(slide, tx, ry, tw, rh, [(onetxt, fsz, (NAVY if LIGHT else "FFFFFF"), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE)

    def render_vision(slide, points, x, y, w, h):
        """愿景展望（vision）：上下鎏金细线夹起一句居中大号愿景主张，下方并列若干支柱短卡承接——给"未来愿景 /
        发展蓝图 / 我们的目标"这类展望页做呈现（区别于纯金句：愿景＝主张＋支柱）。文字缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)]
        if not pts:
            return
        lw = int(w * 0.24)
        add_bar(slide, x + (w - lw) // 2, y + int(h * 0.04), lw, 9000, GOLD)
        stmt = (pts[0].get("text", "") or "").strip()
        sw = int(w * 0.82)
        sx = x + (w - sw) // 2
        sth = int(h * (0.5 if len(pts) > 1 else 0.72))
        fsz = 34
        while fsz > 18 and _lines_at(stmt, fsz, sw) * int(fsz * 1.42 * _EMU_PER_PT) > sth:
            fsz -= 1
        add_text(slide, sx, y + int(h * 0.12), sw, sth, [(stmt, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
        pillars = pts[1:4]
        if pillars:
            m = len(pillars)
            gap = int(w * 0.04)
            pw = (int(w * 0.82) - gap * (m - 1)) // m
            px0 = x + (w - (pw * m + gap * (m - 1))) // 2
            py, ph = y + int(h * 0.66), int(h * 0.26)
            for j, p in enumerate(pillars):
                cx = px0 + j * (pw + gap)
                add_card_panel(slide, cx, py, pw, ph, border=True, alpha=92, radius=0.08)
                add_bar(slide, cx, py, pw, int(ph * 0.06), (GOLD if j == 0 else ACCENT2))
                hd, bd = _label_split(p.get("text", ""))
                if not hd:
                    hd, bd = (p.get("text", "") or "").strip(), ""
                runs = [(hd, max(13, SZ_BODY - 1), (NAVY if LIGHT else "FFFFFF"), True)]
                if bd:
                    runs.append((bd, max(11, SZ_BODY - 4), (MUTED if LIGHT else CREAM), False))
                add_text(slide, cx + int(pw * 0.08), py + int(ph * 0.1), pw - int(pw * 0.16), ph - int(ph * 0.16), runs,
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, space_after=4)
        add_bar(slide, x + (w - lw) // 2, y + h - int(h * 0.05), lw, 9000, GOLD)

    def render_story(slide, points, x, y, w, h):
        """故事弧线（story）：把叙事按"起→承→转→合"沿一条上扬的路径逐拍推进，每拍一张卡（拍名色条 + 内容），
        卡间带箭头连接符顺连、逐拍升高＝情节递进——给"客户故事 / 品牌历程 / 案例叙事"做呈现（区别于平铺时间线）。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        beats = ["起", "承", "转", "合", "续", "终"]
        _sep = re.compile(r"[、，,;；/／\n]+")
        gap = int(w * 0.03)
        cw = (w - gap * (n - 1)) // n
        ch = int(h * 0.4)
        rise = int(h * 0.4)
        prev = None
        for i in range(n):
            p = pts[i]
            cx = x + i * (cw + gap)
            cy = y + h - ch - int(rise * (i / max(1, n - 1)))
            add_card_panel(slide, cx, cy, cw, ch, border=True, alpha=93, radius=0.05)
            bcol = GOLD if (i == 0 or i == n - 1) else ACCENT2
            badge_h = int(ch * 0.24)
            add_bar(slide, cx, cy, cw, badge_h, bcol)
            add_text(slide, cx, cy, cw, badge_h, [((beats[i] if i < len(beats) else str(i + 1)), max(13, SZ_BODY - 2), _ink_for(bcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            if not head:
                head, body = (p.get("text", "") or "").strip(), ""
            runs = [(head, max(12, SZ_BODY - 2), (NAVY if LIGHT else "FFFFFF"), True)]
            if body:
                feats = [s.strip() for s in _sep.split(body) if s.strip()]
                runs.append(("· " + "  ".join(feats[:2]), max(11, SZ_BODY - 5), (MUTED if LIGHT else CREAM), False))
            add_text(slide, cx + int(cw * 0.07), cy + badge_h, cw - int(cw * 0.14), ch - badge_h, runs,
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, space_after=4)
            if prev is not None:
                _conn(slide, prev[0], prev[1], cx, cy + ch // 2, GOLD, 1.6, True)
            prev = (cx + cw, cy + ch // 2)

    def render_profile(slide, points, x, y, w, h):
        """人物名片（profile）：左侧一枚大圆头像章（姓名首字）+ 右侧姓名（大号）、头衔（鎏金）、逐条简介——聚焦
        **单个**人物做呈现（区别于团队介绍的一排多人）。适用于"创始人 / 嘉宾 / 负责人介绍"。文字缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)]
        if not pts:
            return
        name, title = _label_split(pts[0].get("text", ""))
        if not name:
            name, title = (pts[0].get("text", "") or "").strip(), ""
        ph = min(h, int(h * 0.9))
        py = y + (h - ph) // 2
        ava = min(int(w * 0.26), ph, 2600000)
        ax = x + int(w * 0.04)
        ay = py + (ph - ava) // 2
        try:
            ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(ax), Emu(ay), Emu(ava), Emu(ava))
            _shape_fill(ov, ACCENT2)
            ov.line.color.rgb = _hex(GOLD)
            ov.line.width = Pt(2.0)
            ov.shadow.inherit = False
        except Exception:  # noqa: BLE001
            pass
        add_text(slide, ax, ay, ava, ava, [((name[:1] if name else "·"), max(28, int(ava / _EMU_PER_PT * 0.42)), _ink_for(ACCENT2), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
        tx = ax + ava + int(w * 0.05)
        tw = x + w - tx - int(w * 0.04)
        nfz = 30
        while nfz > 18 and _lines_at(name, nfz, tw) > 1:
            nfz -= 1
        add_text(slide, tx, py + int(ph * 0.06), tw, int(ph * 0.2), [(name, nfz, (NAVY if LIGHT else "FFFFFF"), True)],
                 align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.BOTTOM)
        if title:
            add_text(slide, tx, py + int(ph * 0.27), tw, int(ph * 0.12), [(title, SZ_BODY, GOLD, False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP)
        add_bar(slide, tx, py + int(ph * 0.42), int(w * 0.06), 8000, GOLD)
        bios = pts[1:6]
        if bios:
            runs = []
            for p in bios:
                hd, bd = _label_split(p.get("text", ""))
                txt = (hd + "：" + bd) if (hd and bd) else (hd or bd or (p.get("text", "") or "").strip())
                if txt:
                    runs.append(("· " + txt, max(12, SZ_BODY - 3), (MUTED if LIGHT else CREAM), False))
            if runs:
                add_text(slide, tx, py + int(ph * 0.48), tw, int(ph * 0.48), runs,
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=6)

    def render_manifesto(slide, points, x, y, w, h):
        """宣言主张（manifesto）：左侧通栏鎏金强调条 + 右侧逐条大号"信条"声明（超大序号 + 主张文字），
        无卡片、平铺有力＝一份掷地有声的主张书——给"我们的理念 / 品牌主张 / 服务承诺"做呈现（区别于金句 / 回顾）。"""
        pts = [p for p in points if isinstance(p, dict)][:6]
        n = max(1, len(pts))
        add_bar(slide, x, y, int(w * 0.014), h, GOLD)
        tx = x + int(w * 0.06)
        gap = int(h * 0.03)
        rh = (h - gap * (n - 1)) // n
        numw = int(w * 0.1)
        for i in range(n):
            p = pts[i]
            ry = y + i * (rh + gap)
            add_text(slide, tx, ry, numw, rh, [("%02d" % (i + 1), min(46, max(24, int(rh / _EMU_PER_PT * 0.5))), GOLD, True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            txt = head if (head and not body) else ((head + "　" + body) if head else (p.get("text", "") or "").strip())
            cx = tx + numw + int(w * 0.02)
            cw2 = x + w - cx - int(w * 0.03)
            fsz = 22
            while fsz > 14 and _lines_at(txt, fsz, cw2) * int(fsz * 1.35 * _EMU_PER_PT) > rh:
                fsz -= 1
            add_text(slide, cx, ry, cw2, rh, [(txt, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE)
            if i < n - 1:
                add_bar(slide, cx, ry + rh, cw2, 6000, (CARD_BORDER if LIGHT else NAVY_HI))

    def render_casestudy(slide, points, x, y, w, h):
        """案例剖析（case study）：把一个案例拆成"挑战→方案→成效"并列剖面，末栏成效用鎏金高亮＝结果导向——
        给"客户案例 / 项目复盘 / 实战解析"做呈现。栏数 3~4，文字缩字号绝不溢出、深浅主题都跟色、绘制异常优雅退化。"""
        pts = [p for p in points if isinstance(p, dict)][:4]
        n = max(1, len(pts))
        labels = ["挑战", "方案", "成效", "复盘"]
        _sep = re.compile(r"[、，,;；/／\n]+")
        gap = int(w * 0.035)
        cw = (w - gap * (n - 1)) // n
        for i in range(n):
            p = pts[i]
            cx = x + i * (cw + gap)
            is_result = (i == n - 1 and n >= 2)
            add_card_panel(slide, cx, y, cw, h, border=True, alpha=(96 if is_result else 92), radius=0.07)
            hcol = GOLD if is_result else ACCENT2
            hdr_h = int(h * 0.16)
            try:
                hb = slide.shapes.add_shape(MSO_SHAPE.ROUND_2_SAME_RECTANGLE, Emu(cx), Emu(y), Emu(cw), Emu(hdr_h))
                _shape_fill(hb, hcol)
                hb.line.fill.background()
                hb.shadow.inherit = False
                try:
                    hb.adjustments[0] = 0.14
                except Exception:  # noqa: BLE001
                    pass
            except Exception:  # noqa: BLE001
                pass
            head, body = _label_split(p.get("text", ""))
            lab = labels[i] if i < len(labels) else ("环节 %d" % (i + 1))
            if head:
                lab = lab + " · " + head
            hsz = 16
            while hsz > 12 and _lines_at(lab, hsz, cw - int(cw * 0.1)) > 1:
                hsz -= 1
            add_text(slide, cx, y, cw, hdr_h, [(lab, hsz, _ink_for(hcol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            feats = [s.strip() for s in _sep.split(body) if s.strip()] if body else []
            if not feats:
                whole = (p.get("text", "") or "").strip()
                if whole and not head:
                    feats = [whole]
            ty = y + hdr_h + int(h * 0.05)
            th = y + h - ty - int(h * 0.05)
            if feats:
                fsz = SZ_BODY
                while fsz > 11 and len(feats[:6]) * int(fsz * 1.9 * _EMU_PER_PT) > th:
                    fsz -= 1
                body_col = (NAVY if LIGHT else "FFFFFF") if is_result else (MUTED if LIGHT else CREAM)
                runs = [("· " + f, fsz, body_col, is_result) for f in feats[:6]]
                add_text(slide, cx + int(cw * 0.08), ty, cw - int(cw * 0.14), th, runs,
                         align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=6)

    def render_agendarail(slide, points, x, y, w, h):
        """议程目录（agenda rail）：左侧一条"议程"索引栏 + 右侧逐条带序号的章节条目——给正文页里的**议程 / 章节导航 /
        分节目录**做呈现（区别于系统自动生成的整份目录页）。条目 3~8，文字缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)][:8]
        n = max(1, len(pts))
        rail_w = int(w * 0.24)
        add_card_panel(slide, x, y, rail_w, h, border=True, alpha=94, radius=0.06)
        add_bar(slide, x, y, rail_w, int(h * 0.02), GOLD)
        add_text(slide, x + int(rail_w * 0.1), y + int(h * 0.14), rail_w - int(rail_w * 0.2), int(h * 0.4),
                 [("议程", 30, (NAVY if LIGHT else "FFFFFF"), True), ("AGENDA", 13, GOLD, True)],
                 align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, space_after=6)
        add_text(slide, x + int(rail_w * 0.1), y + int(h * 0.66), rail_w - int(rail_w * 0.2), int(h * 0.28),
                 [("共 %d 项" % n, SZ_BODY, (MUTED if LIGHT else CREAM), False)],
                 align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP)
        lx = x + rail_w + int(w * 0.05)
        gap = int(h * 0.03)
        rh = (h - gap * (n - 1)) // n
        dia = min(int(rh * 0.66), 560000)
        for i in range(n):
            p = pts[i]
            ry = y + i * (rh + gap)
            dcy = ry + (rh - dia) // 2
            ncol = GOLD if i == 0 else ACCENT2
            try:
                ov = slide.shapes.add_shape(MSO_SHAPE.OVAL, Emu(lx), Emu(dcy), Emu(dia), Emu(dia))
                _shape_fill(ov, ncol)
                ov.line.fill.background()
                ov.shadow.inherit = False
            except Exception:  # noqa: BLE001
                pass
            add_text(slide, lx, dcy, dia, dia, [("%02d" % (i + 1), max(12, int(dia / _EMU_PER_PT * 0.42)), _ink_for(ncol), True)],
                     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE, tight=True)
            head, body = _label_split(p.get("text", ""))
            txt = head if (head and not body) else ((head + "　" + body) if head else (p.get("text", "") or "").strip())
            tx = lx + dia + int(w * 0.025)
            tw = x + w - tx - int(w * 0.03)
            fsz = SZ_BODY
            while fsz > 12 and _lines_at(txt, fsz, tw) * int(fsz * 1.4 * _EMU_PER_PT) > rh:
                fsz -= 1
            add_text(slide, tx, ry, tw, rh, [(txt, fsz, (NAVY if LIGHT else "FFFFFF"), False)],
                     align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.MIDDLE)
            if i < n - 1:
                add_bar(slide, tx, ry + rh, tw, 6000, (CARD_BORDER if LIGHT else NAVY_HI))

    def render_gratitude(slide, points, x, y, w, h):
        """致谢收束（gratitude）：超大号居中致谢词 + 鎏金分隔线 + 下方补充寄语 / 落款——给正文里的**致谢收束**页
        做呈现（比系统固定结尾页更丰富，可带寄语与署名）。致谢词自适应缩字号绝不溢出、深浅主题都跟色。"""
        pts = [p for p in points if isinstance(p, dict)]
        head_txt, subs = "感谢聆听", []
        if pts:
            h0, b0 = _label_split(pts[0].get("text", ""))
            head_txt = (h0 if (h0 and not b0) else (pts[0].get("text", "") or "").strip()) or head_txt
            subs = pts[1:5]
        hw = int(w * 0.86)
        hx = x + (w - hw) // 2
        hth = int(h * 0.4)
        fsz = 54
        while fsz > 28 and _lines_at(head_txt, fsz, hw) * int(fsz * 1.3 * _EMU_PER_PT) > hth:
            fsz -= 1
        add_text(slide, hx, y + int(h * (0.14 if subs else 0.24)), hw, hth, [(head_txt, fsz, (NAVY if LIGHT else "FFFFFF"), True)],
                 align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
        lw = int(w * 0.2)
        add_bar(slide, x + (w - lw) // 2, y + int(h * 0.6), lw, 10000, GOLD)
        if subs:
            runs = []
            for p in subs:
                hd, bd = _label_split(p.get("text", ""))
                txt = (hd + "：" + bd) if (hd and bd) else (hd or bd or (p.get("text", "") or "").strip())
                if txt:
                    runs.append((txt, SZ_BODY, (MUTED if LIGHT else CREAM), False))
            if runs:
                add_text(slide, hx, y + int(h * 0.66), hw, int(h * 0.28), runs,
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP, space_after=8)

    def render_content_page(slide, pg_title, points, illus, layout, cstyle=0, tstyle=0, table=None, chart=None, image=None, forced=None, take=None, continuation=False):
        """内容页：**多版式 × 多卡面 × 多标题轮换 + 背景图融合**——每页观感都不同（用户 2026-06-11；参照会销母版升级）。
        layout：cards_right/cards_left＝图隐一侧·卡片竖排另一侧；row＝图在上·卡片横排在下；grid＝半透底图 + 图标宫格；focus＝单点聚焦大卡。
        版式按内容自适应回退（宫格需 4/6 条短要点、横排需 3 条短要点，不满足则回退竖排），保证永不错乱。
        take：本页底部「收口金句/小结」文本（#333）——非空则版心**整体抬高一条**给它让位，各版式自动跟随、绝不被压住。"""
        bx, by = MARGIN_X, BODY_TOP
        bw, bh = W - 2 * MARGIN_X, H - BODY_TOP - MARGIN_Y - 330000  # 底部留页码条
        if take:  # 有收口金句：版心再让出一条（与下方主循环画收口行的位置同口径），卡片/图示自动缩到金句之上，绝不打架
            bh -= 460000   # #334：留足金句一行 + 它与页脚之间的呼吸空隙（原 360000 只够金句本身、金句框底贴着页脚分隔线仅 20000≈0.5mm）
        _cur_dark["d"] = _img_darkness(illus) if illus else (0.2 if LIGHT else 0.6)  # 记下本页背景暗度→遮罩/填充据此取不透明度
        if table:  # 原生表格页：贴题大图打底 + **重遮罩**（每页都有背景图、又不干扰高密度表格阅读）+ 原生可编辑表格
            if illus:
                place_cover_picture(slide, 0, 0, W, H, illus)
                add_overlay(slide, "FFFFFF" if LIGHT else NAVY, _panel_alpha(heavy=True))  # 重纱：图只留底纹、表格清晰
            else:
                grad_bg(slide, NAVY, NAVY_HI)
            _title_fade(slide, False)  # 顶部压色在**表格之下**：表格永远在最上面、可随时编辑（用户 issue2：遮罩绝不盖文字）
            render_table(slide, table, bx, by, bw, bh)
            content_header(slide, pg_title, tstyle=tstyle, name="owl:title")
            return "table"  # 表格页版式恒定（面板锁版式）：回传给 role_sink 记账，仅供前端标注、不参与"你选的版式"比对
        if chart:  # 原生图表页：贴题大图打底 + 重遮罩（每页都有背景图、又不抢图表视觉）+ 原生可编辑图表
            if illus:
                place_cover_picture(slide, 0, 0, W, H, illus)
                add_overlay(slide, "FFFFFF" if LIGHT else NAVY, _panel_alpha(heavy=True))
            else:
                grad_bg(slide, NAVY, NAVY_HI)
            _title_fade(slide, False)  # 顶部压色在**图表之下**：图表永远在最上面、可随时编辑（用户 issue2：遮罩绝不盖文字）
            render_chart(slide, chart, bx, by, bw, bh)
            content_header(slide, pg_title, tstyle=tstyle, name="owl:title")
            return "chart"  # 图表页版式恒定（面板锁版式）：回传给 role_sink 记账，仅供前端标注、不参与"你选的版式"比对
        # T128·配图页：与表格页/图表页同构——贴题大图打底 + 重遮罩 + 用户指定的那张图**完整**放进版心。
        # 取不到图时（出稿入口已预解析过、正常走不到）直接落下去按普通要点页渲，绝不留一页空白。
        _img_asset = docimages.pool_get((image or {}).get("ref") or "") if image else None
        if _img_asset is not None:
            if illus:
                place_cover_picture(slide, 0, 0, W, H, illus)
                add_overlay(slide, "FFFFFF" if LIGHT else NAVY, _panel_alpha(heavy=True))  # 重纱：背景只留底纹、配图清晰
            else:
                grad_bg(slide, NAVY, NAVY_HI)
            _title_fade(slide, False)  # 顶部压色在配图**之下**：图与标题永远在最上面（用户 issue2：遮罩绝不盖内容）
            _cap = (image.get("alt") or "").strip()
            _cap_h = 300000 if _cap else 0   # 有图注就在版心底部让出一条，图缩到它之上；没图注一分不让
            place_contain_picture(slide, bx, by, bw, bh - _cap_h, _img_asset.data)
            if _cap:
                add_text(slide, bx, by + bh - _cap_h, bw, _cap_h,
                         [(_cap, SZ_AUX, (MUTED if LIGHT else CREAM), False)],
                         align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.BOTTOM)
            content_header(slide, pg_title, tstyle=tstyle, name="owl:title")
            docimages.note_embedded()
            return "image"  # 配图页版式恒定（面板锁版式）：同表格/图表页，只回传记账
        n = len(points)
        # 逐条定图标（用户：图标要与文字**强关联**、且**同页不重复**）：模型指定优先→按文字→同页去重；
        # 一次性算好、写回 p["_icon"]，后面各版式的 _icon_of 直接取用。
        if points:
            for _p, _ic in zip(points, ppt_icons.assign_icons(points)):
                if isinstance(_p, dict):
                    _p["_icon"] = _ic
        # —— 版式**按内容自适应**（确定性、绝不错乱、绝不溢出）：短关键词列表**优先走语义图标版式**
        #    （宫格/横排，最出彩、贴用户母版"每条配贴意思的图标"）；长内容走左右竖卡（左右由轮换给）。
        #    注意：这里**内容优先**——绝不因轮换没排到 grid 就让"6 个短关键词"退化成光秃秃的数字卡。
        layout, stat_items, bar_items, paras, _q0 = _decide_layout(pg_title, points, layout, forced=forced, continuation=continuation)
        # 背景与排版相互呼应（用户诉求B）：竖卡页有配图时，看配图左右哪半更干净平整，就把卡片压到那半——
        # 主体留在另一半露出来、文字落在干净处，"背景+文字"成一个整体；配图左右差不多时保持轮换给的左右（维持变化）。
        if layout in ("cards_left", "cards_right") and illus:
            _cs = _calm_side(illus)
            if _cs == "left":
                layout = "cards_left"
            elif _cs == "right":
                layout = "cards_right"
        # 逐页配图：**深浅主题、所有版式都保留背景图**（用户 2026-06-11"逐页配图要保留"＋2026-06-25"每页都要有背景图"）。
        #   复合版式(左正文右数字卡)过去走干净底，现也铺图——靠下方的整页重遮罩保正文/数字卡可读。
        has_img = bool(illus)
        _scrim = "FFFFFF" if LIGHT else NAVY  # 压图色：深色压深蓝、**浅色压白**——配图露一侧、卡片侧压白、深字清晰
        if has_img:
            place_cover_picture(slide, 0, 0, W, H, illus)
        else:
            grad_bg(slide, NAVY, NAVY_HI)
        # 顶部标题区压色放在**正文之前**（背景图之上、正文之下）：所有正文/卡片/图示永远在最上层、可随时编辑
        #（用户 issue2：遮罩绝不盖住文字。原先此压色画在正文**之后**＝一整张满幅形状盖在正文上，正文在 PPT 里选不中、改不了）。
        #  它本就是"顶部渐隐、其下全透明"，移到正文下不改观感；标题仍由末尾 content_header 画在最上层、照样清晰。
        _title_fade(slide, has_img)
        if layout == "composite":  # 复合版式：左正文段落 + 右数字卡（一页同时容纳叙述与关键数据，省页又丰富）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))  # 复合页正文多→遮罩取内容档(35%~45%透的较实一端)、深字/数字卡读得清又透出真实场景
            render_composite(slide, paras, stat_items, bx, by, bw, bh)
        elif layout == "gauge":  # 完成度环形仪表盘（浅底环 + 鎏金进度弧 + 圆心百分比 + 标签）——由 _pct_split 内部拆百分比
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_gauge(slide, points, bx, by, bw, bh)
        elif layout == "radar":  # 能力雷达图（原生蛛网图·多维分值一眼看长短板）——由 _score_split 内部拆维度分值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_radar(slide, points, bx, by, bw, bh)
        elif layout == "share":  # 构成饼图（原生饼图·各部分占整体一眼看清）——由 _share_split 内部拆类别数值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_share(slide, points, bx, by, bw, bh)
        elif layout == "curve":  # 趋势折线图（原生折线图·某指标随时间怎么走一眼看清）——由 _curve_split 内部拆时段数值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_curve(slide, points, bx, by, bw, bh)
        elif layout == "area":  # 累计/规模面积图（原生面积图·某体量随时间攒到多大一眼看清）——由 _curve_split 内部拆时段数值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_area(slide, points, bx, by, bw, bh)
        elif layout == "gantt":  # 甘特图 / 项目排期（横向工期条·各条按起止落在共享时间轴上·起点错开体现先后·条长即工期）——由 _gantt_split 内部拆任务区间
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_gantt(slide, points, bx, by, bw, bh)
        elif layout == "waterfall":  # 瀑布图 / 桥图（纵向浮动柱·按运行合计接力·增鎏金减铜橙总额中性灰·柱间连接线）——由 _waterfall_split 内部拆总额/增减
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_waterfall(slide, points, bx, by, bw, bh)
        elif layout == "bullet":  # 子弹图 / 目标达成条（每指标一条水平轨·测量条＝实际·达标鎏金未达标铜橙·竖刻度线＝目标·右标实际/目标）——由 _bullet_split 内部拆实际/目标
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_bullet(slide, points, bx, by, bw, bh)
        elif layout == "dumbbell":  # 哑铃图 / 连接点对比（每类别一条量程轴·前值铜橙点后值鎏金点·两点连线示差距·共享量程比跨类别）——由 _dumbbell_split 内部拆前值/后值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_dumbbell(slide, points, bx, by, bw, bh)
        elif layout == "stats":  # 数字卡片网格（大数值 + 说明）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_stats(slide, stat_items, bx, by, bw, bh, cols=(3 if len(stat_items) >= 5 else 2))
        elif layout == "bars":  # 对比条形图
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_bars(slide, bar_items, bx, by, bw, bh)
        elif layout == "cards_right":  # 有图：图渐隐右侧、卡片在右半；**无图：卡片占满整宽**，不留空半边
            if has_img:
                add_fade(slide, 0, 0, W, H, [(0.0, _scrim, 6), (0.45, _scrim, 34), (1.0, _scrim, 92)], 0)
            cw = int(bw * 0.47) if has_img else bw
            render_cards(slide, points, bx + bw - cw, by, cw, bh, cstyle=cstyle)
        elif layout == "cards_left":  # 同理：有图卡片在左半；无图卡片占满整宽
            if has_img:
                add_fade(slide, 0, 0, W, H, [(0.0, _scrim, 92), (0.55, _scrim, 34), (1.0, _scrim, 6)], 0)
            cw = int(bw * 0.47) if has_img else bw
            render_cards(slide, points, bx, by, cw, bh, cstyle=cstyle)
        elif layout == "twocol":  # 对比/并列双栏：两面板并排对照
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_twocol(slide, points, bx, by, bw, bh)
        elif layout == "quadrant":  # 象限/四宫格矩阵：2×2 + 中央鎏金十字轴
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_quadrant(slide, points, bx, by, bw, bh)
        elif layout == "staircase":  # 阶梯进阶：上升楼梯（步步登高）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_staircase(slide, points, bx, by, bw, bh)
        elif layout == "funnel":  # 漏斗：梯形带从宽到窄（转化逐级收敛）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_funnel(slide, points, bx, by, bw, bh, pyramid=False)
        elif layout == "pyramid":  # 金字塔：梯形带从窄到宽（层级逐级扩展）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_funnel(slide, points, bx, by, bw, bh, pyramid=True)
        elif layout == "hub":  # 中心辐射：核心圆 + 外围卡片圆 + 强调色细连线（核心+周边拓扑）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_hub(slide, _hub_center_label(pg_title), points, bx, by, bw,
                       _reserve_legend(slide, points, bx, by, bw, bh))  # 说明文字落底部图例，绝不丢（§5d）
        elif layout == "cycle":  # 循环 / 闭环：环形节点 + 带箭头连线首尾相接（周而复始）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_cycle(slide, points, bx, by, bw,
                         _reserve_legend(slide, points, bx, by, bw, bh))  # 说明文字落底部图例，绝不丢（§5d）
        elif layout == "concentric":  # 同心圆 / 圈层：核心圈 + 层层向外包裹的圆环带（由内而外）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_concentric(slide, points, bx, by, bw,
                              _reserve_legend(slide, points, bx, by, bw, bh))  # 说明文字落底部图例，绝不丢（§5d）
        elif layout == "venn":  # 维恩 / 交集：2~3 个半透明圆交叠（交叠处加深＝交集 / 共同点）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_venn(slide, points, bx, by, bw,
                        _reserve_legend(slide, points, bx, by, bw, bh))  # 说明文字落底部图例，绝不丢（§5d）
        elif layout == "orgtree":  # 组织架构 / 树形层级：根节点 + 肘形连线分叉到子节点（自上而下分级）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_orgtree(slide, points, bx, by, bw, bh, root_label=_org_root_label(pg_title))
        elif layout == "compare":  # 方案 / 定价对比：2~4 个并排方案列（round2SameRect 页眉条 + 白底卡 + 要点行）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_compare(slide, points, bx, by, bw, bh)
        elif layout == "chain":  # 流程箭头链 / 价值链：首尾相扣的横向箭头链（chevron + homePlate，环节逐级传递）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_chain(slide, points, bx, by, bw, bh)
        elif layout == "roadmap":  # 里程碑路线图 / 横向时间轴：横轴 + 菱形节点（diamond）+ 上下交替"年份+事件"卡
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_roadmap(slide, points, bx, by, bw, bh)
        elif layout == "team":  # 团队介绍 / 人物卡：一排"圆头像章（oval + 姓名首字徽标）+ 姓名 + 头衔 + 简介"
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_team(slide, points, bx, by, bw, bh)
        elif layout == "hexagon":  # 六边形蜂巢 / 模块集群：互锁的平顶六边形带（hexagon 预设·鎏金/铜橙交替 + 居中标签）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_hex(slide, points, bx, by, bw, bh)
        elif layout == "checklist":  # 检查清单 / 实施清单：逐行勾选清单（鎏金圆角勾选框 + ✓ 字形 + 条目）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_checklist(slide, points, bx, by, bw, bh)
        elif layout == "beforeafter":  # 前后对比：左右双面板（左沉静头条 / 右强调头条）+ 中间 rightArrow 右向箭头
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_beforeafter(slide, points, bx, by, bw, bh)
        elif layout == "probsolve":  # 痛点→对策：逐行"痛点卡（八角警示）→ notchedRightArrow → 对策卡（鎏金强调条）"映射表
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_probsolve(slide, points, bx, by, bw, bh)
        elif layout == "testimonial":  # 客户评价 / 证言墙：并排评价卡（大号鎏金引号「 + 客户原话 + 可选署名）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_testimonial(slide, points, bx, by, bw, bh)
        elif layout == "trend":  # KPI 增长指标 / 业绩看板：一排指标卡（指标名 + 大数值 + 升/降箭头趋势条 upArrow/downArrow）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_trend(slide, points, bx, by, bw, bh)
        elif layout == "faq":  # 常见问答 / FAQ：纵向问答卡（「问」铭牌 plaque + 问题加粗 + 铜橙强调条 + 解答正文）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_faq(slide, points, bx, by, bw, bh)
        elif layout == "awards":  # 荣誉资质 / 获奖认证墙：并排奖章卡（鎏金圆盘 + 五角星徽 star5 + 奖项名 + 颁发方/年份）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_awards(slide, points, bx, by, bw, bh)
        elif layout == "quote":  # 引用/金句聚焦页：大引号 + 居中大字
            if has_img:
                # 引文居中、可能压到配图的亮处（如正中的金球）→ 文字带(中下部)压重一点，保证大字始终读得清；顶部稍透、图还露一点。
                add_fade(slide, 0, 0, W, H, [(0.0, _scrim, 35), (0.35, _scrim, 78), (1.0, _scrim, 90)], 90)
            render_quote(slide, (_q0.get("text") if _q0 else ""), bx, by, bw, bh)
        elif layout == "timeline":  # 流程/步骤：竖向时间线（编号圆点串成先后顺序）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_timeline(slide, points, bx, by, bw, bh)
        elif layout == "timeline_h":  # 流程/步骤：横向阶梯时间线（步少且短，铺满宽屏，与竖向轮换）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_timeline_h(slide, points, bx, by, bw, bh)
        elif layout == "row":  # 图在上半、下半渐隐压（深蓝/浅白）、卡片横排在下
            row_h = int(bh * 0.50)
            if has_img:  # 有图：图在上半、卡片横排压在下半渐隐带上
                add_fade(slide, 0, int(H * 0.26), W, H - int(H * 0.26), [(0.0, _scrim, 0), (0.42, _scrim, 64), (1.0, _scrim, 94)], 90)
                row_y = by + bh - row_h
            else:  # 无图：横排卡在版心**垂直居中**，不再挤在下半、上半空一大块（与 focus/聚焦页同一治法）
                row_y = by + (bh - row_h) // 2
            render_cards_row(slide, points, bx, row_y, bw, row_h, cstyle=cstyle)
        elif layout == "grid":  # 半透底图（均匀压）+ 图标宫格；条目多(7~9)走 3 列卡片墙、少(4~6)走 2 列
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_grid(slide, points, bx, by, bw, bh, cols=(3 if n >= 7 else 2))
        elif layout == "numbers":  # 编号要点：大号鎏金序号（01 02 03…）领衔的编号卡阵（逐条编号/依次列举）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_numbers(slide, points, bx, by, bw, bh)
        elif layout == "pillars":  # 支柱要点：2~4 根带鎏金顶帽的立柱（几大支柱/四梁八柱）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_pillars(slide, points, bx, by, bw, bh)
        elif layout == "spotlight":  # 主次聚焦：左主角大卡 + 右配角小卡（一主多次/重中之重）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_spotlight(slide, points, bx, by, bw, bh)
        elif layout == "iconrows":  # 图标特性：整行"方形图标 + 标题 + 说明"的特性清单（功能特性/N 大特性）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_iconrows(slide, points, bx, by, bw, bh)
        elif layout == "featurecards":  # 特性图卡：2~3 列卡片、顶部居中图标（并列亮点图文卡墙）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_featurecards(slide, points, bx, by, bw, bh)
        elif layout == "zigzag":  # 图文交错：整幅按行铺开、图标左右交替（杂志图文流）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_zigzag(slide, points, bx, by, bw, bh)
        elif layout == "accentcards":  # 色带卡片：竖排卡、左缘粗色带逐条换色
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_accentcards(slide, points, bx, by, bw, bh)
        elif layout == "sidebar":  # 侧栏要点：左侧竖栏计数 + 右侧圆点清单
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_sidebar(slide, points, bx, by, bw, bh)
        elif layout == "ribboncards":  # 绶带卡片：2~3 列卡、顶部鎏金绶带压标题
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_ribboncards(slide, points, bx, by, bw, bh)
        elif layout == "notecards":  # 便签卡：宫格卡、左上角小色标（便利贴翻角）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_notecards(slide, points, bx, by, bw, bh)
        elif layout == "duolist":  # 双列清单：左右两列、鎏金勾选圆点（一屏更多条目）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_duolist(slide, points, bx, by, bw, bh)
        elif layout == "iconband":  # 图标横条：通栏横带分 N 格、每格图标 + 标签
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_iconband(slide, points, bx, by, bw, bh)
        elif layout == "framecards":  # 边框卡：极简透明描边卡 + 标题下短鎏金线
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_framecards(slide, points, bx, by, bw, bh)
        elif layout == "statement":  # 主张要点：顶部主张大卡 + 下方支撑要点小卡
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_statement(slide, points, bx, by, bw, bh)
        elif layout == "columnchart":  # 纵向柱状图（原生簇状柱·标签=数值纵向比高低）——由 bar_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_columnchart(slide, bar_items, bx, by, bw, bh)
        elif layout == "donutchart":  # 占比圆环图（原生圆环·类别构成中空更透气）——由 _share_split 内部拆类别数值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_donutchart(slide, points, bx, by, bw, bh)
        elif layout == "progressbars":  # 进度条看板（多完成度并排水平进度条）——由 _pct_split 内部拆百分比
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_progressbars(slide, points, bx, by, bw, bh)
        elif layout == "lollipop":  # 棒棒糖图（细茎 + 端点圆点·轻盈比长短）——由 bar_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_lollipop(slide, bar_items, bx, by, bw, bh)
        elif layout == "rankbars":  # 数据排行榜（按值降序 + 名次奖牌 + 比例条）——由 bar_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_rankbars(slide, bar_items, bx, by, bw, bh)
        elif layout == "pictograph":  # 图形单位图（一排小圆点表数量·图形化计数）——由 bar_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_pictograph(slide, bar_items, bx, by, bw, bh)
        elif layout == "scorecards":  # 星级评分卡（五角星按分值点亮 + 数值）——由 _score_split 内部拆维度分值
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_scorecards(slide, points, bx, by, bw, bh)
        elif layout == "kpigrid":  # 指标矩阵（整齐磁贴阵·顶部色条 + 大数值 + 指标名）——由 stat_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_kpigrid(slide, stat_items, bx, by, bw, bh)
        elif layout == "bignumber":  # 巨型数字（2~4 个硬指标超大号并栏）——由 stat_items 供数据
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_bignumber(slide, stat_items, bx, by, bw, bh)
        elif layout == "thermometer":  # 温度计进度（竖直液柱按百分比升起并排比高低）——由 _pct_split 内部拆百分比
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_thermometer(slide, points, bx, by, bw, bh)
        elif layout == "versus":  # 正面对决：左右两阵营面板 + 中央鎏金 VS 圆牌（两强直接对垒）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_versus(slide, points, bx, by, bw, bh)
        elif layout == "proscons":  # 利弊清单：左优势（✓ 鎏金）/ 右不足（✗ 铜橙）双栏逐条列示
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_proscons(slide, points, bx, by, bw, bh)
        elif layout == "scalebalance":  # 天平权衡：鎏金横梁 + 菱形支点 + 左右两只吊盘（利益取舍称一称）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_scalebalance(slide, points, bx, by, bw, bh)
        elif layout == "splitpanel":  # 一分为二：整卡中央鎏金竖线劈开、左右两面同框对照（一体两面）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_splitpanel(slide, points, bx, by, bw, bh)
        elif layout == "clash":  # 针锋相对：上下通栏面板 + 下向/上向箭头对冲 + 中央焦点圆（白热化交锋）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_clash(slide, points, bx, by, bw, bh)
        elif layout == "comparetable":  # 对照表：鎏金表头（对比项｜方案一｜方案二）+ 斑马条数据行（逐维对照）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_comparetable(slide, points, bx, by, bw, bh)
        elif layout == "choicecards":  # 抉择卡：2~3 张带 A/B/C 字母徽标的选项卡 + 底部"推荐/备选"判定标签
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_choicecards(slide, points, bx, by, bw, bh)
        elif layout == "tiercompare":  # 分级对比：自上而下的段位横带（金/铜/中性色分档 + 名次徽标）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_tiercompare(slide, points, bx, by, bw, bh)
        elif layout == "spectrum":  # 谱系定位：一条鎏金横轴 + 沿轴等距节点（上下交替标签，连续谱上比程度）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_spectrum(slide, points, bx, by, bw, bh)
        elif layout == "tradeoff":  # 取舍权衡：逐行"获得（鎏金片）→ 菱形 → 代价（铜橙片）"的得失对照
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_tradeoff(slide, points, bx, by, bw, bh)
        elif layout == "snake":  # 蛇形流程：步骤卡蛇形折返（行间箭头顺连）——步骤多也省空间保顺序
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_snake(slide, points, bx, by, bw, bh)
        elif layout == "swimlane":  # 泳道流程：每条一条横向泳道（角色标签牌 + 泳道内步骤小卡箭头顺连）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_swimlane(slide, points, bx, by, bw, bh)
        elif layout == "fishbone":  # 鱼骨图：水平主脊 + 右端"结果"箭头牌 + 上下交替斜插鱼刺挂主因卡（因果归纳）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_fishbone(slide, points, bx, by, bw, bh)
        elif layout == "pipeline":  # 流水线：横贯圆角管道 + 等距阀门圆节点 + 节点下标签（连续贯通不断流）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_pipeline(slide, points, bx, by, bw, bh)
        elif layout == "layers":  # 分层架构：自上而下紧贴通栏色带 + 左端色标（顶层强调→往下渐沉·叠层堆叠）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_layers(slide, points, bx, by, bw, bh)
        elif layout == "gridmatrix":  # 网格矩阵：4~9 条铺成 2~3 列磁贴阵（序号圆点 + 纯文字·平铺并列无先后）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_gridmatrix(slide, points, bx, by, bw, bh)
        elif layout == "mindmap":  # 思维导图：中央"核心"牌 + 分支卡左右对称展开连接符牵回中心（中心发散）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_mindmap(slide, points, bx, by, bw, bh)
        elif layout == "network":  # 关系网络：节点沿椭圆均布 + 两两全连边（多对多关联·网状交织）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_network(slide, points, bx, by, bw, bh)
        elif layout == "phases":  # 阶段推进：2~4 根阶段立柱（上圆角"阶段 N"标头 + 柱身逐条 + 柱间右箭头·成块推进）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_phases(slide, points, bx, by, bw, bh)
        elif layout == "branch":  # 分支决策：菱形"决策"节点 + 带箭头连接符分叉牵出 2~4 张结果卡（判定分流）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_branch(slide, points, bx, by, bw, bh)
        elif layout == "cta":  # 行动号召：居中大号主张 + 支撑短句 + 底部鎏金"按钮"胶囊（促动收尾）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_cta(slide, points, bx, by, bw, bh)
        elif layout == "contact":  # 联系方式：逐行"渠道首字圆标 + 渠道名 + 内容"的联系信息条
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_contact(slide, points, bx, by, bw, bh)
        elif layout == "recap":  # 要点回顾：逐条"左金线 + 鎏金序号圆 + 结论文字"的收束小结
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_recap(slide, points, bx, by, bw, bh)
        elif layout == "vision":  # 愿景展望：上下金线夹居中大号愿景主张 + 下方并列支柱短卡
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_vision(slide, points, bx, by, bw, bh)
        elif layout == "story":  # 故事弧线：起承转合逐拍升高的卡（拍名色条）+ 卡间箭头顺连（情节递进）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_story(slide, points, bx, by, bw, bh)
        elif layout == "profile":  # 人物名片：左侧大圆头像章（姓名首字）+ 右侧姓名 / 头衔 / 逐条简介（聚焦单人）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_profile(slide, points, bx, by, bw, bh)
        elif layout == "manifesto":  # 宣言主张：左侧通栏金条 + 右侧逐条"超大序号 + 主张"的信条声明（平铺有力）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_manifesto(slide, points, bx, by, bw, bh)
        elif layout == "casestudy":  # 案例剖析：挑战→方案→成效并列剖面，末栏成效鎏金高亮（结果导向）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_casestudy(slide, points, bx, by, bw, bh)
        elif layout == "agendarail":  # 议程目录：左侧"议程"索引栏 + 右侧逐条带序号章节（正文里的分节导航）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_agendarail(slide, points, bx, by, bw, bh)
        elif layout == "gratitude":  # 致谢收束：超大号致谢词 + 鎏金分隔线 + 下方寄语 / 落款（比固定结尾页更丰富）
            if has_img:
                add_overlay(slide, _scrim, _mask_alpha("content"))
            render_gratitude(slide, points, bx, by, bw, bh)
        else:  # focus：单点聚焦
            if has_img:
                add_fade(slide, 0, 0, W, H, [(0.0, _scrim, 18), (1.0, _scrim, 86 if LIGHT else 82)], 90)
            p0 = points[0] if points else {"text": "（无要点）"}
            st = p0.get("stat") if isinstance(p0, dict) else None
            if st:  # 单点是"数值｜说明" → **大数字强调卡**（参照品牌 PPT 的 1/12 那种）
                val, label = st
                cw = int(bw * 0.64)
                cx = bx + (bw - cw) // 2
                ch = int(bh * 0.66)
                cy = by + (bh - ch) // 2
                add_card_panel(slide, cx, cy, cw, ch, border=(not LIGHT), alpha=90, radius=0.08)
                vsz = 80 if _disp_len(val) <= 4 else (60 if _disp_len(val) <= 7 else 40)
                add_text(
                    slide, cx, cy + int(ch * 0.14), cw, int(ch * 0.44),
                    _num_unit_runs(val, vsz, GOLD), align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
                )
                add_text(
                    slide, cx + int(cw * 0.08), cy + int(ch * 0.60), cw - int(cw * 0.16), int(ch * 0.32),
                    [(label, SZ_BODY, CREAM, False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP,
                )
            else:
                txt = p0.get("text", "（无要点）")
                txt = re.sub(r"[\s。．，,；;、]+$", "", txt) or txt  # 居中聚焦大字不带句末标点，免末尾"。"等孤立换行、更像标语
                cx, cw = bx + int(bw * 0.10), bw - int(bw * 0.20)
                textw = cw - int(cw * 0.12)
                # 单点聚焦的正文可能很长 → **自适应缩字号**，让整段落进卡内、绝不溢出（字号保 ≥13pt 可读下限）。
                fsz = 24
                while fsz > 13 and _lines_at(txt, fsz, textw) * int(fsz * 1.35 * _EMU_PER_PT) + 360000 > bh:
                    fsz -= 1
                flines = _lines_at(txt, fsz, textw)
                ch = min(bh, max(int(bh * 0.34), flines * int(fsz * 1.35 * _EMU_PER_PT) + 360000))
                # 无配图时整段在版心**垂直居中**（短句不再吊在底部、上方空一大截）；有配图时仍贴底，
                # 压在底部加深的渐隐带上、白字读得清（像海报标语），故那种情形保持原样。
                fcy = (by + bh - ch) if has_img else (by + (bh - ch) // 2)
                add_card_panel(slide, cx, fcy, cw, ch, border=(cstyle == 0), alpha=88)
                add_text(
                    slide, cx + int(cw * 0.06), fcy, cw - int(cw * 0.12), ch,
                    [(txt, fsz, CREAM, True)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
                )
        # 注：顶部标题区压色 _title_fade 已在**正文之前**画好（背景图之上、正文之下）——正文永远在最上层、可随时编辑（issue2）。
        content_header(slide, pg_title, tstyle=tstyle, name="owl:title")
        return layout  # 本页**真正渲出**的版式 id（已含 _decide_layout 强制/回落判定 + 干净侧左右翻转）：
        #                回传给 role_sink 记账 → 前端据此提示"你选的版式这页放不下、已自动换成 X 呈现"（所见即所得·诚实）

    # —— 封面页：背景图(或渐变) + 白色大标题居中、鎏金强调条、暖白副标题 ——
    cover = prs.slides.add_slide(blank)
    if role_sink is not None:
        role_sink.append({"role": "cover"})  # 逐页角色收集（三栏编辑用）：封面永远是第一张
    paint_bg(cover, "cover", cover_bg)
    # 封面文字配色：深色封面用白字；**浅色封面用深色字**（深海军蓝标题 + 石板灰蓝副标，浅底上读得清、更像参考品牌手册）。
    _ct = pal["title"] if LIGHT else COVER_TITLE
    _cs = pal["body"] if LIGHT else COVER_SUB
    tlen = _disp_len(outline["title"])
    # 封面文字与背景相互呼应（用户B：文字与背景重心错开、落在干净处）：**长标题**在**深色大图封面**上，
    # 落到背景更干净的一侧、避开视觉重心那侧；短标题或浅色干净底封面仍居中（经典稳妥、零改动）。
    _full = W - 2 * MARGIN_X
    _cside = _calm_side(cover_bg) if (cover_bg and not LIGHT and tlen > 13) else None
    # 封面排版三选（用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」）：在线编辑选中封面右键就能切。
    #   显式选了就**盖过**上面按背景重心的自动判断（标题/鎏金条/眉题随之同侧、深色封面还会补一道方向性渐隐让白字读得清）；
    #   "auto" ＝维持自动、逐字节零回归。
    if cover_align == "left":
        _cside = "left"
    elif cover_align == "right":
        _cside = "right"
    elif cover_align == "center":
        _cside = None
    # 长标题给更宽文框 → 换行收在 2 行内、避免末行只剩 1 个字（孤字）；左/右对齐文字仍贴外缘、不压另一侧配图重心。
    _wfrac = 0.62 if tlen <= 20 else 0.80
    if _cside == "left":      # 背景重心在右 → 文字靠左
        _tx, _tw, _talign, _barx = MARGIN_X, int(_full * _wfrac), PP_ALIGN.LEFT, MARGIN_X
    elif _cside == "right":   # 背景重心在左 → 文字靠右
        _tw = int(_full * _wfrac)
        _tx, _talign, _barx = W - MARGIN_X - _tw, PP_ALIGN.RIGHT, W - MARGIN_X - 720000
    else:                     # 居中（短标题 / 浅色封面 / 对称背景）
        _tx, _tw, _talign, _barx = MARGIN_X, _full, PP_ALIGN.CENTER, int(W * 0.5 - 360000)
    # 偏置(长标题)封面：在标题那一侧加一道**方向性渐隐**——标题侧压暗、白字弹出来读得清；另一侧保持通透让配图露脸。
    #   （用户：标题落干净处、图要露；这样"标题清晰"与"配图高燃"两头都顾。）仅深色有图封面、且标题偏置时生效。
    if cover_bg and not LIGHT and _talign != PP_ALIGN.CENTER:
        if _cside == "left":
            add_fade(cover, 0, 0, W, H, [(0.0, NAVY, 52), (0.5, NAVY, 14), (1.0, NAVY, 0)], 0)
        elif _cside == "right":
            add_fade(cover, 0, 0, W, H, [(0.0, NAVY, 0), (0.5, NAVY, 14), (1.0, NAVY, 52)], 0)
    # 封面双语"文档类型"标签（参照参考封面"品牌手册 / BRAND MANUAL"）：主标题上方、与标题同侧对齐。
    _kind = _doc_kind_label(outline["title"])
    if _kind:
        if _kind[0]:
            _kind_runs = [(_kind[0], 16, _ct, True), ("   " + _kind[1], 11, _cs, False)]
        else:
            # 标题已自带中文类型词（如"…手册"）→ 只留英文大写小标签当眉题，避免与标题重复
            _kind_runs = [(_kind[1], 13, _cs, True)]
        add_text(
            cover, _tx, int(H * 0.215), _tw, int(H * 0.07),
            [_kind_runs],
            align=_talign, anchor=MSO_ANCHOR.BOTTOM,
        )
    add_bar(cover, _barx, int(H * 0.60), 720000, 64000, GOLD)  # 短鎏金强调条（随标题同侧）
    # 封面主标题按长度自动定档（§3.1 H0：40~54pt）；配高一点的文框，长标题换行也不溢出
    cover_sz = 54 if tlen <= 10 else (46 if tlen <= 18 else SZ_COVER)
    add_text(
        cover, _tx, int(H * 0.30), _tw, int(H * 0.28),
        [(outline["title"], cover_sz, _ct, True)],
        align=_talign, anchor=MSO_ANCHOR.MIDDLE,
        name="owl:cover_title",  # 出身盖章：封面大标题框——供页内直接编辑「点封面标题就改」，写回整份 title（默认落点页，不盖它点上去毫无反应）
    )
    _chips = _cover_chips(outline["subtitle"])
    if _chips:
        # 关键词条：居中一排描边胶囊（白字 + 强调色描边），参照参考封面底部"全天候 ｜ 精准 ｜ 可靠"。
        _cfs = 13
        _cap_h = 360000
        _cy = int(H * 0.66)
        _pad, _gap = 190000, 150000
        _widths = [int(_disp_len(c) * _cfs * _EMU_PER_PT) + 2 * _pad for c in _chips]
        _x = (W - (sum(_widths) + _gap * (len(_chips) - 1))) // 2
        for _c, _cw in zip(_chips, _widths):
            _cap = cover.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Emu(_x), Emu(_cy), Emu(_cw), Emu(_cap_h))
            _cap.fill.background()
            _cap.line.color.rgb = _hex(GOLD)
            _cap.line.width = Pt(1.0)
            _cap.shadow.inherit = False
            try:
                _cap.adjustments[0] = 0.5
            except Exception:  # noqa: BLE001
                pass
            add_text(cover, _x, _cy, _cw, _cap_h, [(_c, _cfs, _ct, False)], align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
            _x += _cw + _gap
    elif outline["subtitle"]:
        add_text(
            cover, MARGIN_X, int(H * 0.64), W - 2 * MARGIN_X, int(H * 0.12),
            [(outline["subtitle"], SZ_SUBTITLE, _cs, False)],
            align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.TOP,
            name="owl:cover_subtitle",  # 出身盖章：封面副标题框（**整段原文**一框装下时才盖）——供页内直接编辑，写回整份 subtitle；
            # 关键词胶囊分支(_cover_chips)是把副标题拆成多块、不装原文全文，故那条路径不盖（沿用 verbatim 铁律·认不回原文就不改）
        )
    # 封面放 LOGO（§四：居中上方，**约页宽 24% × 页高 21%** 内等比缩放、绝不裁切变形——
    #   用户 2026-07-26「LOGO 放大」：原 16%×14% 偏小、封面中央不够醒目；1.5 倍微放大到 24%×21%
    #   （约 8.1 × 4.0 cm）——主标题还能正常放、LOGO 明显但不喧宾夺主）。
    # cover_logo（2026-10-22·记忆面板「PPT 格式」）：浅色皮肤也要放这一套的 LOGO，但**不**因此把整套翻成深色。
    #   默认 False ＝ 原行为（只有品牌色启用时才放），逐字节零回归。
    if (brand_on or cover_logo) and ppt_assets.logo_bytes():
        try:
            ldata = ppt_assets.logo_bytes()
            iw, ih = ppt_assets.img_size(ldata, fallback=(400, 400))
            box_w, box_h = int(W * 0.24), int(H * 0.21)
            scale = min(box_w / iw, box_h / ih)
            lw, lh = int(iw * scale), int(ih * scale)
            pic = cover.shapes.add_picture(
                io.BytesIO(ldata), Emu((W - lw) // 2), Emu(int(H * 0.06)), width=Emu(lw), height=Emu(lh)
            )
            pic.name = "LOGO"
        except Exception:  # noqa: BLE001 LOGO 放置失败不影响成片
            pass

    def content_header(slide, page_title, tstyle=0, *, name=None):
        """内容/目录页页眉：白色标题（H2）。tstyle 换标题点缀避免单一：0=标题下鎏金横条；1=标题左侧鎏金竖条。
        **长标题自动缩字号、一行放下**，绝不换行压住下方鎏金条/正文（用户"绝不溢出/压字"）。
        name＝给标题文字框盖的出身记号（内容页传 'owl:title'；目录页不传＝不盖章，目录标题不该被当成可编辑页标题）。"""
        bx = MARGIN_X + (220000 if tstyle == 1 else 0)
        bw = W - 2 * MARGIN_X - (220000 if tstyle == 1 else 0)
        fsz = SZ_TITLE
        while fsz > 16 and _lines_at(page_title, fsz, bw) > 1:
            fsz -= 1
        if tstyle == 1:  # 标题左侧鎏金竖条 + 标题（不同于"下划线"）
            add_bar(slide, MARGIN_X, MARGIN_Y + 60000, 70000, 620000, GOLD)
            add_text(slide, bx, MARGIN_Y, bw, 900000, [(page_title, fsz, TEXT_LIGHT, True)], anchor=MSO_ANCHOR.MIDDLE, name=name)
        else:  # 标题 + 下方鎏金横条
            add_text(slide, bx, MARGIN_Y, bw, 900000, [(page_title, fsz, TEXT_LIGHT, True)], anchor=MSO_ANCHOR.MIDDLE, name=name)
            add_bar(slide, MARGIN_X, MARGIN_Y + 900000, 1200000, 50000, GOLD)

    def section_divider(num, sec_title):
        """章节过渡页（§2.2/§5）：**本节贴题背景图** + 鎏金大号章节序号（大数字级）+ 白色 H1 章节标题 + 鎏金条。"""
        slide = prs.slides.add_slide(blank)
        paint_bg(slide, "section", illus_for(sec_title))
        add_text(
            slide, MARGIN_X, int(H * 0.26), W - 2 * MARGIN_X, int(H * 0.22),
            [(f"{num:02d}", 72, GOLD, True)], anchor=MSO_ANCHOR.MIDDLE,
        )
        add_bar(slide, MARGIN_X, int(H * 0.50), 900000, 56000, GOLD)
        add_text(
            slide, MARGIN_X, int(H * 0.54), W - 2 * MARGIN_X, int(H * 0.18),
            [(sec_title, SZ_SECTION, TEXT_LIGHT, True)], anchor=MSO_ANCHOR.TOP,
        )

    # —— 目录页：**只此一页**，列出全部章节标题（≥2 节才做）。条目多则自动双列、行高自适应铺满，绝不分页（用户要求）——
    #    skip_toc（在线编辑「删除目录页」）＝这份不排目录：≥2 节也不做、逐页角色里也不留 toc（用户 2026-07-12）。
    toc = outline.get("toc") or []
    if len(toc) >= 2 and not skip_toc:
        slide = prs.slides.add_slide(blank)
        if role_sink is not None:
            role_sink.append({"role": "toc"})  # 目录页（≥2 节才有）：系统自动页、不进逐页编辑
        paint_bg(slide, "toc", cover_bg)
        content_header(slide, "目录")
        render_toc(slide, toc, MARGIN_X, BODY_TOP, W - 2 * MARGIN_X, H - BODY_TOP - MARGIN_Y)

    # —— 内容页：每节直接出内容页（标题就在页内）。**不再单独做"章节过渡页"**——
    #    用户 2026-06-11：一个标题占一页太罗嗦多余，合并到内容页即可。
    # 标题样式**全 deck 统一**（用户 2026-07-10：「每个 PPT 标题样式要统一，要么线条都在标题下面、要么都在前面，
    #   不能这页在下、下页在前」）：故标题点缀**不进轮换**、恒走一种——与目录页同口径 tstyle=0（标题下鎏金横条）。
    #   要整体换风格就改这一个 TITLE_STYLE 常量、全 deck 一起换，绝不逐页 0↔1 交替（历史 bug＝翻页标题忽左忽右）。
    TITLE_STYLE = 0
    # 版式轮换组合：(图文布局 layout, 卡面样式 cstyle)。**只轮换正文观感**，标题一律 TITLE_STYLE 同款。
    #   grid 图标宫格 / row 横排卡 / focus 聚焦 由 render_content_page **按内容强制**（短关键词→宫格/横排），不靠此表；
    #   此表只为**长内容竖卡页**提供"左/右交替 + 卡面(0圈图标/1鎏金图标/2大号编号)"轮换，连着翻不死板。
    LOOKS = [
        ("cards_right", 0), ("cards_left", 1), ("cards_right", 2),
        ("cards_left", 0), ("cards_right", 1), ("cards_left", 2),
    ]   # 干净轮换：左右严格交替(配图换边) × 卡面 0→1→2 循环；6 条**全不重复**，
        # 连着翻每页正文观感都不同(用户"排版别单一/不死板")，而标题点缀始终同款(全 deck 统一)。
    total = len(outline["pages"])
    content_no = 0
    # 版式雷同自动错开（deck 级）：相邻的**通用回落页**若版式撞车，就换一种「装得下同款内容」的中性版式，整套不再千篇一律。
    #   与 annotate_pages_layout **共用同一个** _diversify_generic_layouts → 面板「当前版式」＝真渲结果；显式/专属版式页恒 None、原样不动。
    _variety = _diversify_generic_layouts(outline["pages"])
    _sec_ord = -1
    for idx, pg in enumerate(outline["pages"], start=1):
        if pg.get("section_first"):
            _sec_ord += 1
        # 重绘按编辑器的节序号，复用按实体页序号。插图和续页也各自占一个背景位。
        if _sec_ord in _regen_fresh_by_sec:
            illus = _regen_fresh_by_sec[_sec_ord]
        elif idx <= len(_illus_seq) and _illus_seq[idx - 1]:
            illus = _illus_seq[idx - 1]
        else:
            illus = illus_for(pg["title"])  # 逐页键＝该页标题（每页背景与该页内容契合·用户 2026-06-26）
        slide = prs.slides.add_slide(blank)
        if role_sink is not None:
            role_sink.append({"role": "content", "section": _sec_ord, "first": bool(pg.get("section_first"))})
        lay, cs = LOOKS[content_no % len(LOOKS)]
        _actual_lay = render_content_page(slide, pg["title"], pg["bullets"], illus, layout=lay, cstyle=cs, tstyle=TITLE_STYLE, table=pg.get("table"), chart=pg.get("chart"), image=pg.get("image"), forced=(pg.get("layout_hint") or _variety[idx - 1]), take=pg.get("takeaway"), continuation=not bool(pg.get("section_first")))
        # 逐页记下**真正渲出**的版式（归一到显示 id：timeline_h→timeline、cards_left→cards_right，与面板画廊 id 同口径）——
        #   供前端把"用户挑的版式"与"这页实际渲成的版式"比对：不一致（如 5 段硬选维恩被回落成宫格）就如实提示、不再"所见非所得"。
        #   §改一处先摸全链：这就是渲染循环真喂给 render_content_page 的那次判定，**单一真源**、绝不另算一套。
        if role_sink is not None and role_sink and isinstance(_actual_lay, str) and _actual_lay:
            role_sink[-1]["layout"] = _LAYOUT_CANON_DISPLAY.get(_actual_lay, _actual_lay)
        content_no += 1
        # —— 底部收口金句 / 小结（#333，参照会销参考 PPT 每页底部一句 takeaway）：版心已让位（render_content_page take=），
        #    这里画在品牌条正上方、居中；深色主题暖白、浅色主题深蓝；若以"短前缀："起头（如"核心转变：…"）前缀鎏金点睛。缺则不画、零回归。
        _tk = (pg.get("takeaway") or "").strip()
        if _tk:
            _mk = re.match(r"^([^：:，,。.！!？?\s]{1,8}[：:])\s*(.+)$", _tk)
            _body_col = CREAM   # 主题正文色（已按主题重绑）：深色＝纯白 FFFFFF、浅色＝石板蓝 44516B，各自主题底上都清晰；
            #                     绝不能用 NAVY——它在浅色主题已被重绑成「浅背景色 F4F7FC」，当文字色会近乎隐形（#333 修）
            if _mk and _mk.group(2).strip():
                _tk_runs = [[(_mk.group(1), SZ_TAKE, GOLD, True), (_mk.group(2).strip(), SZ_TAKE, _body_col, False)]]
            else:
                _tk_runs = [(_tk, SZ_TAKE, _body_col, False)]
            # 金句框**底**距页脚分隔线（H-MARGIN_Y-_TK_FOOT_UP）留 _TK_BOX_GAP 呼吸空隙——#334 修：原贴着页脚仅 20000≈0.5mm
            #   与页脚品牌条糊成一团（背景较亮/较杂的页尤其明显）；现拉开约 3.3mm，两行清清爽爽分开（版心已同步多让位 460000）。
            #   盒子几何统一走 _takeaway_box（渲染画它、反读认它同一处出数）——#620：老 PPT 反读时靠它把这句认回 takeaway。
            _tk_x, _tk_y, _tk_w, _tk_h = _takeaway_box(W, H)
            add_text(
                slide, _tk_x, _tk_y, _tk_w, _tk_h,
                _tk_runs, align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.BOTTOM, space_after=0,
                name="owl:takeaway",  # 出身盖章：比 _takeaway_box 几何反读更硬——回读时一眼认出「这框是小结」，供页内直接编辑
            )
        # —— 页脚（辅助级，落在安全区内不越界）：细分隔线 + 右侧页码。
        #    用户 2026-07-02 issue4：**删掉每页重复的左侧品牌标语文字框**（副标题/标题那条，每页都一样、纯噪音）；
        #    页码保留（他明确说没让删页码）。分隔线保留＝仍有清爽的页脚基线。
        fy = H - MARGIN_Y - 250000
        add_bar(slide, MARGIN_X, fy, W - 2 * MARGIN_X, 6000, CARD_BORDER if LIGHT else NAVY_HI)
        ty = H - MARGIN_Y - 230000
        add_text(
            slide, W - MARGIN_X - 1000000, ty, 1000000, 230000,
            [(f"{idx} / {total}", SZ_AUX, MUTED, False)],
            align=PP_ALIGN.RIGHT, anchor=MSO_ANCHOR.BOTTOM,
        )

    # —— 结尾页：背景图(或渐变) + 居中致谢、鎏金条（与封面呼应，结构齐全合质检⑧）——
    end = prs.slides.add_slide(blank)
    if role_sink is not None:
        role_sink.append({"role": "closing"})  # 结尾致谢页：系统自动页、永远最后一张
    paint_bg(end, "closing", cover_bg)
    add_text(
        end, MARGIN_X, int(H * 0.40), W - 2 * MARGIN_X, int(H * 0.20),
        [("谢谢观看", SZ_SECTION, COVER_TITLE, True)],
        align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
    )
    add_bar(end, int(W * 0.5 - 360000), int(H * 0.60), 720000, 64000, GOLD)

    # —— 基础动画（开发文档 4.4 原生可编辑增强）：给每页加一个温和的淡入切换，放映时整套演示更顺滑专业。
    #    纯放映元数据、逐页 try 兜底——失败的页就是无过渡的普通页（不崩、不动一字内容）。——
    for _sl in prs.slides:
        _apply_slide_transition(_sl, "fade", "med")

    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()
