# -*- coding: utf-8 -*-
"""PPT 要点解析族（2026-08-22 从 pptxgen.py 等价拆出·升级方案 4.10 热点下降第二块）：
把「一行要点文字 → 结构化图表数据」的纯解析函数与配套正则/词表整块平移——逐字节未动、只搬不改。
pptxgen.py 顶层 from .pptparse import ... 原样再导出：本文件渲染函数与既有测试（直引 pptxgen._bullet_split 等）零改动。
无渲染依赖、无全局状态（ppt_icons 仍在用点函数内延迟导入）——本模块可独立单测。
"""
import re
import unicodedata


def _label_split(t: str):
    """把"标签：说明"拆成 (标签, 说明)；无冒号或标签过长则 (None, 原文)。用于对比双栏的小标题。"""
    m = re.match(r"^\s*([^：:，。！？、\-—\n]{1,12})\s*[：:]\s*(\S.*)$", (t or "").strip())
    if m:
        return m.group(1).strip(), m.group(2).strip()
    return None, (t or "").strip()


_BA_PREFIX = (r"(?:改造|优化|升级|改版|改进|实施|使用|改革|整改|治理|上线|变革|转型|部署|迁移|重构|应用|"
              r"数字化|信息化|智能化|自动化|流程|引入)?")


_BA_BEFORE_RE = re.compile(_BA_PREFIX + r"前|此前|原先|原来|过去|从前|以前|之前|旧版|老版|before", re.I)


_BA_AFTER_RE = re.compile(_BA_PREFIX + r"后|此后|现在|如今|当下|新版|现版|after", re.I)


def _beforeafter_split(points):
    """把若干「标签：说明」点按"前 / 后"标签分成 (before, after) 两组（各为 [(head, body), ...]）。
    每个点都必须能 _label_split 出标签、且标签 fullmatch 到"前组"或"后组"词表；只要有一个点分不出、
    或最终某一组为空，就回 None（让上层回落，绝不把分不干净的内容硬塞进前后双面板）。"""
    if not points:
        return None
    before, after = [], []
    for p in points:
        if not isinstance(p, dict):
            return None
        head, body = _label_split(p.get("text", ""))
        if not head:
            return None
        h = head.strip()
        if _BA_BEFORE_RE.fullmatch(h):
            before.append((head, body))
        elif _BA_AFTER_RE.fullmatch(h):
            after.append((head, body))
        else:
            return None
    if before and after:
        return before, after
    return None


_CN_SURNAMES = set(
    "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢"
    "姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤欧庞樊兰"
    "殷成包柴娄关路季麻邰云钮孟雍"
)


_PERSON_SEP_CHARS = "·•・･｜丨|/／、，,：:"   # 姓名与头衔间允许的分隔符（含各种中点/竖线/斜杠/顿号/逗号/冒号）


_PERSON_HEAD_RE = re.compile(
    r"^\s*([^\s" + _PERSON_SEP_CHARS + r"。！？；;]{2,4})(?:\s*[" + _PERSON_SEP_CHARS + r"]\s*|\s+)(\S.*)$"
)


_PERSON_ROLE_RE = re.compile(r"^([^，,。;；、：:]{1,16})[，,。;；、：:]\s*(.+)$")


def _person_split(t: str):
    """把人物名册条目拆成 (姓名, 头衔, 简介)。姓名＝开头 2~4 字、其后接分隔符(·／｜／空格／顿号／逗号／冒号)；
    余下＝"头衔[，/：简介]"，头衔取首个标点前、其余作简介。取不到"姓名+分隔"形态则 (None, '', '')。
    **只做形态拆分、不判姓氏**（姓氏门控在 _looks_person_entry 里）——团队版式的"门控"与"渲染"共用这一个拆分，
    口径一致：门控认成人名册的，渲染就能正确拆出姓名/头衔/简介，不会再把整条当姓名糊进头像卡。"""
    m = _PERSON_HEAD_RE.match((t or "").strip())
    if not m:
        return None, "", ""
    name, rest = m.group(1).strip(), m.group(2).strip()
    role, bio = rest, ""
    mm = _PERSON_ROLE_RE.match(rest)
    if mm:
        role, bio = mm.group(1).strip(), mm.group(2).strip()
    return name, role, bio


def _looks_person_entry(t: str) -> bool:
    """判断一条要点是否像"人物名册条目"：形如"姓名〔分隔〕头衔…"、姓名 2~4 字且首字是常见姓氏。
    分隔符认 ·／・／｜／空格／顿号／逗号／冒号 等自然写法（不再只认冒号）。用于团队 / 人物卡版式的**内容门控**——
    只有真·人名册才触发头像卡，"决策：…""规模：…""职责：…"等论述条（首字非姓氏）照旧不触发。"""
    name, _role, _bio = _person_split(t or "")
    return bool(name) and 2 <= _disp_len(name) <= 4 and name[:1] in _CN_SURNAMES


def _disp_len(s: str) -> float:
    """显示长度：中文/全角≈1.0，西文≈0.55（§8 行宽估算近似），用于密度/换行估算。"""
    import unicodedata

    return sum(1.0 if unicodedata.east_asian_width(c) in ("W", "F") else 0.55 for c in str(s))


_ICON_TAG_RE = re.compile(
    r"^\s*[\[\(（［【]\s*(?:图标|icon)\s*[:：]\s*([A-Za-z_]+)\s*[\]\)）］】]\s*", re.I
)


def _extract_icon(text: str):
    """剥离要点开头模型指定的图标标记 `[图标:name]` / `[icon:name]`（中英文括号、冒号都认），
    返回 (icon|None, 干净文字)。name 不在已知图标集内则忽略——但**标记一定剥掉、绝不当正文显示**。"""
    raw = text or ""
    m = _ICON_TAG_RE.match(raw)
    if not m:
        return None, raw.strip()
    from . import ppt_icons

    name = m.group(1).strip().lower()
    rest = raw[m.end():].strip()
    return (name if ppt_icons.is_known(name) else None), rest


_STAT_PIPE_RE = re.compile(r"^\s*(.+?)\s*[｜丨|]\s*(.+?)\s*$")   # 全角竖线｜＝模型明确标"数字卡"的强信号


_STAT_COLON_RE = re.compile(r"^\s*(.+?)\s*[：:—–]\s*(.+?)\s*$")  # 冒号/破折号＝弱信号：值要像数字才算


_STAT_VAL_RE = re.compile(r"[0-9０-９]|[万千百亿]|[+＋]|[%％]|级|余")


_CLEAN_NUM_VAL_RE = re.compile(r"^[+＋]?[0-9０-９]{1,6}(?:[.．][0-9０-９]+)?[+＋]?\s?[^\s]{0,3}$")


_YEAR_VAL_RE = re.compile(r"^(?:19|20)[0-9０-９]{2}\s*年?$")


def _stat_split(text: str):
    """把"数值｜说明"拆成 (数值, 说明) 做**数字卡**（大数字 + 小标签，参照品牌 PPT 关键数据）。
    全角竖线｜＝模型明确要数字卡 → 任何**短值**都认（连"国网·南网｜定制供应"也认，绝不漏）；
    冒号/破折号＝弱信号 → 值要带数字/量级感才认（避免把"目标：做到极致"误当数字卡）。不符返回 None。"""
    t = text or ""
    m = _STAT_PIPE_RE.match(t)
    if m:
        val, label = m.group(1).strip(), m.group(2).strip()
        # "标签A：X｜标签B：Y"＝两边各是一对"标签：内容"的**对比**结构（如"我们：全栈自研｜对手：外采拼装"），不是数字卡：
        # 数字卡的"值"永远是个值（数字/短名如"3.2 亿元""国网·南网"），绝不会自己也是一对"标签：内容"。
        # 这类不当大数字卡（否则把"我们：全栈自研"整坨当大数字很别扭），返回 None 交回对比版式（compare）自然承接。
        if _label_split(val)[0] is not None and _label_split(label)[0] is not None:
            return None
        if val and label and _disp_len(val) <= 10 and _disp_len(label) <= 22:
            # 兼容写反成"标签｜数字"的情形（值侧没数字、说明侧才是数字）：自动对调，让数字当大值、标签当小字，
            # 免得大字显示成标签、关键数字反被缩成小字（如"推理速度｜92"应是 92 大、推理速度 小）。
            if not _STAT_VAL_RE.search(val) and _STAT_VAL_RE.search(label) and _disp_len(label) <= 10:
                val, label = label, val
            return val, label
        return None
    m = _STAT_COLON_RE.match(t)
    if m:
        val, label = m.group(1).strip(), m.group(2).strip()
        # "年份：…"＝时间前缀，年份是时间标签而非统计数字，绝不让它当大数字主角（否则一排 2024/2025/2026 大字喧宾夺主、
        # 把真正的成就/数值挤成小字）。右侧若本身是干净数值（如"1.2 亿""8000 万"）→ 对调让数值当主角、年份退作小字幕
        # （营收预测这类"年→值"自然成卡）；右侧是事件/文字（如"完成 A 轮融资"）→ 不做数字卡，交回普通要点（年份当小标题、成就当正文）。
        if _YEAR_VAL_RE.match(val):
            if _CLEAN_NUM_VAL_RE.match(label) and _STAT_VAL_RE.search(label):
                val, label = label, val
            else:
                return None
        # 常见中文是"标签：数值"（值在冒号右侧，如"成本下降：30%""投资回收期：4年"）——与竖线版对称地自动对调一次，
        # 但仅当左侧无数字、右侧是**紧凑纯数值**（数字打头、显示长度≤8）时才调换：既让关键数字享受大数字卡，
        # 又挡住"技术壁垒高：拥有50项专利"（右侧含词）、"联系电话：13800138000"（右侧过长）这类误判。
        elif (not _STAT_VAL_RE.search(val)) and _CLEAN_NUM_VAL_RE.match(label):
            val, label = label, val
        if val and label and _disp_len(val) <= 10 and _disp_len(label) <= 22 and _STAT_VAL_RE.search(val):
            return val, label
    return None


_FW_DIGITS = {ord("０") + i: ord("0") + i for i in range(10)}


_BAR_RE = re.compile(r"^(.+?)\s*[=＝]\s*([+-]?[0-9]+(?:\.[0-9]+)?)\s*([^\s].{0,4})?$")


def _bar_split(text: str):
    """把"标签 = 数值[单位]"拆成 (标签, 数值float, 显示串) 以做**对比条形图**（如 液体式=30℃、气体式=2.5℃）。
    右侧必须是纯数字才算（避免普通含等号的文字误判）。不符返回 None。"""
    t = (text or "").translate(_FW_DIGITS).strip()
    m = _BAR_RE.match(t)
    if not m:
        return None
    label = m.group(1).strip()
    if not label or _disp_len(label) > 18:
        return None
    try:
        num = float(m.group(2))
    except ValueError:
        return None
    unit = (m.group(3) or "").strip()
    return label, num, (m.group(2) + unit)


_PCT_RE = re.compile(r"^(.*?)[\s:：=＝，,、·\-—]*([0-9]+(?:\.[0-9]+)?)\s*[%％]\s*$")


def _pct_split(text: str):
    """把"标签 + 百分比"拆成 (标签, 百分比 float 0..100, 显示串) 以做**完成度环形仪表盘**（progress rings）。
    百分比须落在**末尾**且在 0..100（"完成度：85%""华东 92.5%"）；标签非空且不过长——与 _stat_split /
    _bar_split 平级的一个"形状识别器"，只被 is_gauge 门控（标题含完成度/达成率类词）时消费，不符返回 None。"""
    t = (text or "").translate(_FW_DIGITS).strip()
    m = _PCT_RE.match(t)
    if not m:
        return None
    label = (m.group(1) or "").strip(" :：=＝，,、·-—\t")
    try:
        pct = float(m.group(2))
    except ValueError:
        return None
    if pct < 0 or pct > 100:                 # 只认真·百分比（>100 或负数→不是完成度环，交回数字卡/要点）
        return None
    if not label or _disp_len(label) > 18:   # 无标签或标签过长→不适合环下短标签，退出（保守，绝不硬塞）
        return None
    return label, pct, (m.group(2) + "%")


_SCORE_RE = re.compile(r"^(.*?)[\s:：=＝，,、·\-—]*([0-9]+(?:\.[0-9]+)?)\s*(?:分|点|pts?|score)?\s*$", re.I)


def _score_split(text: str):
    """把"维度 + 分值"拆成 (维度, 分值 float 0..100) 以做**能力雷达图**（native radar chart）。
    分值须落在**末尾**、可带"分/点/pts/score"后缀、值域 0..100；标签非空且不过长——与 _pct_split /
    _stat_split 平级的"形状识别器"，只被 is_radar 门控（标题含能力模型/综合评估类词）时消费，不符返回 None。
    末尾带百分号一律退出（交回 _pct_split 的完成度环，两个排版分工不抢）。"""
    t = (text or "").translate(_FW_DIGITS).strip()
    if not t or t.endswith("%") or t.endswith("％"):
        return None
    m = _SCORE_RE.match(t)
    if not m:
        return None
    label = (m.group(1) or "").strip(" :：=＝，,、·-—\t")
    try:
        val = float(m.group(2))
    except ValueError:
        return None
    if val < 0 or val > 100:                 # 分值只认 0..100（负数/超纲→不是评分维度，退回要点）
        return None
    if not label or _disp_len(label) > 14:   # 无维度名或过长→雷达轴标签放不下，退出（保守，绝不硬塞）
        return None
    return label, val


_SHARE_RE = re.compile(r"^(.*?)[\s:：=＝，,、·\-—]*([0-9]+(?:\.[0-9]+)?)\s*[%％]?\s*(?:万|亿|个|人|位|次|单|笔|条|家|户|元|万元|亿元)?\s*$")


def _share_split(text: str):
    """把"类别 + 数值"拆成 (类别, 数值 float>0) 以做**构成饼图**（native pie chart：市场份额/收入构成/占比分布）。
    数值须落在**末尾**、可带 % 或常见单位、须为正数；类别名非空且不过长——与 _pct_split / _score_split / _stat_split
    平级的"形状识别器"，只被 is_share 门控（标题含占比/构成/份额类词）时消费，不符返回 None。饼图各片占比由
    render_chart 按各值占总和自动算并标百分比，故这里只需取到正数值即可（%与绝对值都收，混不混单位由标题语义担保）。"""
    t = (text or "").translate(_FW_DIGITS).strip()
    m = _SHARE_RE.match(t)
    if not m:
        return None
    label = (m.group(1) or "").strip(" :：=＝，,、·-—\t")
    try:
        val = float(m.group(2))
    except ValueError:
        return None
    if val <= 0:                             # 占比/构成必须是正值（0 或负→不成饼片，退回要点）
        return None
    if not label or _disp_len(label) > 16:   # 无类别名或过长→饼图切片/图例标签放不下，退出（保守，绝不硬塞）
        return None
    return label, val


_CURVE_RE = re.compile(r"^(.*?)[\s:：=＝，,、·]*([+\-]?[0-9]+(?:\.[0-9]+)?)\s*[%％]?\s*(?:万|亿|个|元|万元|亿元|人|次|单|台|件)?\s*$")


def _curve_split(text: str):
    """把"时段 + 数值"拆成 (时段, 数值 float) 以做**趋势折线图**（native line chart：月度/季度/年度走势）。
    数值须落在**末尾**、可正可负（趋势可升可降）、可带 % 或常见单位；时段名非空且不过长——与 _pct_split /
    _score_split / _share_split 平级的"形状识别器"，只被 is_curve 门控（标题含趋势/走势/曲线类词）时消费，不符返回
    None。与 KPI 业绩看板分工：看板收的是"指标：数值+涨跌词"成对卡（尾带涨跌词故这里不匹配），折线只收干净时段数值。"""
    t = (text or "").translate(_FW_DIGITS).strip()
    m = _CURVE_RE.match(t)
    if not m:
        return None
    label = (m.group(1) or "").strip(" :：=＝，,、·-—\t")
    try:
        val = float(m.group(2))
    except ValueError:
        return None
    if not label or _disp_len(label) > 12:   # 无时段名或过长→折线横轴刻度放不下，退出（保守，绝不硬塞）
        return None
    return label, val


_GANTT_RANGE_RE = re.compile(r"[-–—―~～－至到]")


def _gantt_unit_days(span: str) -> float:
    """从工期段文本认出时间单位、返回"每单位折合天数"（供混排单位时归一）：周7 / 月30 / 季91 / 半年182 / 年365，
    天·日·裸数字均按 1（基准）。仅用于 _gantt_normalize_units 把"第X-Y周"任务与"45-60天"总期折算到同一刻度。"""
    s = span or ""
    if "半年" in s:                                  # 「半年」内含「年」，须先判、免被下面「年」抢走
        return 182.0
    if "年" in s:
        return 365.0
    if "季" in s or re.search(r"[Qq]\s*\d", s):      # 季度 / Q1、Q3…
        return 91.0
    if "月" in s:
        return 30.0
    if "周" in s or "週" in s or "星期" in s:
        return 7.0
    return 1.0                                        # 天 / 日 / 裸数字：作基准单位


def _gantt_normalize_units(rows):
    """**混排时间单位**（如「第X-Y周」任务 + 「45-60」天总期）时，把各行 (起, 止) 按其单位统一折算成天，让工期条
    落在同一时间刻度上。否则周数(1~8)与天数(45~60)挤在一根自适应轴上——周任务被压到最左端一小截、与顶部天数刻度
    完全对不上（用户 2026-07-13 截图实测：「每个项目用时和上边的天数不对应」，"第7-8周"落在第 7~8 天而非第 49~56 天）。
    **单位一致的甘特（全周 / 全月 / 全年）相对比例本就正确、原样返回、零回归**；只有真出现两种以上单位时才折算。"""
    if len(rows) < 2:
        return rows
    units = {(r[4] if len(r) >= 5 else 1.0) for r in rows}
    if len(units) <= 1:                              # 单位一致：比例已对，原样返回（零回归）
        return rows
    out = []
    for r in rows:
        u = r[4] if len(r) >= 5 else 1.0
        out.append((r[0], r[1] * u, r[2] * u, r[3], u))
    return out


def _gantt_split(text: str):
    """把"任务名：起-止工期"拆成 (任务名, 起 float, 止 float, 时段显示串) 以做**甘特图 / 项目排期**。
    值部须是一段「起-止」区间：①含区间连接符（- – — ~ ～ 至 到）②能取到前两个数字 ③止 > 起（要有正向工期）；
    任务名非空且不过长。与 _stat_split / _bar_split / _curve_split 平级的"形状识别器"，只被 is_gantt 门控（标题含
    甘特/排期/工期/进度计划…）时消费，不符返回 None——绝不误伤普通"标签：数值"要点、"标签=数值"条形、时段数值折线。"""
    if not isinstance(text, str):
        return None
    t = text.translate(_FW_DIGITS).strip()
    if not t:
        return None
    m = re.match(r"^(.*?)\s*[：:｜丨|]\s*(.+)$", t)   # 「任务名 : 时段」——非贪婪取第一个冒号/竖线前作任务名
    if not m:
        return None
    name = (m.group(1) or "").strip()
    span = (m.group(2) or "").strip()
    if not name or _disp_len(name) > 16:            # 无任务名或过长→左列放不下，退出（保守）
        return None
    if not _GANTT_RANGE_RE.search(span):            # 值部须是"起-止"区间，绝不把"投入3人5天"误当工期
        return None
    nums = re.findall(r"[0-9]+(?:\.[0-9]+)?", span)
    if len(nums) < 2:
        return None
    try:
        a, b = float(nums[0]), float(nums[1])
    except ValueError:
        return None
    if b <= a:                                      # 止须在起之后（正向工期），否则不是有效排期段
        return None
    # 「第A-B周/月/季…」是**序数区间**：第A个单位从 (A-1) 处起算、一直覆盖到第B个单位末尾，整段应占 [A-1, B]。
    # 起点前挪一格，让「第1-2周」真占满两周(0~2)、相邻「第3-4周」(2~4)首尾相接——不再漏掉每段头一格、也不在两段
    # 之间留一格空档（用户 2026-07-13 甘特复核：每个项目用时要与顶部天数刻度对应、各段彼此衔接）。裸数/天/日等
    # **基数**区间（无「第」，如「45-60天」＝从第45到第60天）本就是绝对刻度、绝不前挪，零回归。
    if "第" in span:
        a = max(0.0, a - 1.0)
    disp = span if _disp_len(span) <= 14 else f"{nums[0]}-{nums[1]}"
    return (name, a, b, disp, _gantt_unit_days(span))   # 第5位＝该段单位折合天数，供混排单位时归一（起止已按序数规整）


_WF_NUM_RE = re.compile(r"[+\-＋－−]?[0-9][0-9,，]*(?:\.[0-9]+)?")


def _waterfall_split(text: str):
    """把"标签：[±]数值"拆成 (标签, 带符号数值 float, 是否显式带正负号 bool, 显示串) 以做**瀑布图 / 桥图**。
    约定：**值前带显式 +/- 号者＝"增减量"（浮动柱·从上一运行合计接力）、不带号者＝"总额"（落地柱·自 0 起）**——
    如此"期初(总额)→增(+)→减(-)→期末(总额)"与"营收(+)→成本(-)→…→净利(总额)"两种财务桥都表达得了。与
    _stat_split / _bar_split / _curve_split / _gantt_split 平级的"形状识别器"，只被 is_waterfall 门控（标题含
    瀑布/桥图/增减/盈亏/资金流…）时消费，不符返回 None——绝不误伤普通"标签：数值"数字卡（那类既无 +/- 号、
    标题又不含瀑布类词，走不到 is_waterfall）。符号取"首个数字 token 自带的正负号"（故"约 +300"仍判为增量）。"""
    if not isinstance(text, str):
        return None
    t = text.translate(_FW_DIGITS).strip()
    if not t:
        return None
    m = re.match(r"^(.*?)\s*[：:｜丨|]\s*(.+)$", t)   # 「标签 : 值」——非贪婪取第一个冒号/竖线前作标签
    if not m:
        return None
    label = (m.group(1) or "").strip()
    val_s = (m.group(2) or "").strip()
    if not label or _disp_len(label) > 16:            # 无标签或过长 → 放不下，退出（保守）
        return None
    nm = _WF_NUM_RE.search(val_s)                     # 值部须含一个（可带正负号的）数字
    if not nm:
        return None
    mtok = nm.group(0)
    signed = mtok[:1] in "+＋-－−"                     # 数字自带正负号 ⇒ 增减浮动柱；否则 ⇒ 总额落地柱
    neg = mtok[:1] in "-－−"
    num_txt = mtok.lstrip("+＋-－−").replace(",", "").replace("，", "")
    try:
        mag = float(num_txt)
    except ValueError:
        return None
    value = -mag if neg else mag
    disp = val_s if _disp_len(val_s) <= 12 else mtok
    return (label, value, signed, disp)


_BULLET_NUM_RE = re.compile(r"[+\-＋－−]?[0-9][0-9,，]*(?:\.[0-9]+)?")


def _bullet_split(text: str):
    """把"指标：实际 / 目标"拆成 (指标名, 实际值 float, 目标值 float, 实际显示串, 目标显示串) 以做**子弹图 / 目标达成条**。
    约定：冒号后用**斜杠**分出"实际 / 目标"两个正数（"销售额：820 / 1000""满意度：92/95""回款：4800万／6000万"）——
    左为实际（实心测量条·可越过目标即超额）、右为目标（竖刻度线）。与 _pct_split（完成度环·单个 0..100 百分比）刻意
    分工：子弹图要的是**实际对目标两个绝对值**、看"做到多少 vs 该做到多少（可超额）"，环形表盘只有一个完成度。与
    _stat_split / _gantt_split / _waterfall_split 平级的"形状识别器"，只被 is_bullet 门控（标题含目标对比/对标/达成对比
    类词）时消费，不符返回 None——绝不误伤普通"标签：数值"数字卡（那类冒号后无"斜杠分两数"，走不到 is_bullet）。"""
    if not isinstance(text, str):
        return None
    t = text.translate(_FW_DIGITS).strip()
    if not t:
        return None
    m = re.match(r"^(.*?)\s*[：:｜丨|]\s*(.+)$", t)   # 「指标 : 实际/目标」——非贪婪取第一个冒号/竖线前作指标名
    if not m:
        return None
    label = (m.group(1) or "").strip()
    rest = (m.group(2) or "").strip()
    if not label or _disp_len(label) > 16:            # 无指标名或过长 → 放不下，退出（保守）
        return None
    parts = re.split(r"\s*[/／]\s*", rest)            # 斜杠分"实际 / 目标"——须**恰两段**（三段以上如网址/日期，退出）
    if len(parts) != 2:
        return None
    act_s, tgt_s = parts[0].strip(), parts[1].strip()
    am = _BULLET_NUM_RE.search(act_s)                 # 两段各须含一个数字（"约820""目标1000"这类带词也认，取其中数字）
    tm = _BULLET_NUM_RE.search(tgt_s)
    if not am or not tm:
        return None

    def _num(tok):                                    # 取带符号数值：显式负号如实判负（下面会拒掉），全角逗号/正负号都归一
        neg = tok[:1] in "-－−"
        mag = tok.lstrip("+＋-－−").replace(",", "").replace("，", "")
        try:
            v = float(mag)
        except ValueError:
            return None
        return -v if neg else v

    actual = _num(am.group(0))
    target = _num(tm.group(0))
    if actual is None or target is None:
        return None
    if actual < 0 or target <= 0:                     # 实际须非负、目标须正（负实际/非正目标画不出对标刻度尺，如实拒）
        return None
    da = act_s if _disp_len(act_s) <= 10 else am.group(0)
    dt = tgt_s if _disp_len(tgt_s) <= 10 else tm.group(0)
    return (label, actual, target, da, dt)


_DUMBBELL_NUM_RE = re.compile(r"[+\-＋－−]?[0-9][0-9,，]*(?:\.[0-9]+)?")


_DUMBBELL_SEP_RE = re.compile(r"\s*(?:vs|→|->|⇒)\s*", re.I)


def _dumbbell_split(text: str):
    """把"类别：前值 vs 后值"拆成 (类别, 前值 float, 后值 float, 前显示串, 后显示串) 以做**哑铃图 / 连接点对比图**。
    约定：冒号后用 **vs / → / ->** 连出**两个非负数**（"华东：820 vs 960""客单价：120 → 156""复购率：56% vs 48%"）——
    两值各画一个圆点、用一段连线相连（前值铜橙点·后值鎏金点、连线长即差距），一眼看清各类别"从多少到多少、差距多大"。
    与子弹图 _bullet_split（实际/目标·**斜杠**·一实心测量条对一目标竖刻度线）刻意分工：哑铃两值**对等**（谁大谁小都行、
    都画点、共用一条量程轴比跨类别位置），子弹是"实际对目标·可超额"。与 _stat_split / _bullet_split / _waterfall_split
    平级的"形状识别器"，只被 is_dumbbell 门控（标题含同比/环比/两期/差距/落差…类词）时消费，不符返回 None——普通
    "标签：数值"数字卡冒号后无"vs/→ 连两数"，走不到 is_dumbbell（且 _stat_split 对"标签：数 vs 数"实测返回 None、
    故这类页 is_stats 天然为假，与子弹图同一干净情形）。"""
    if not isinstance(text, str):
        return None
    t = text.translate(_FW_DIGITS).strip()
    if not t:
        return None
    m = re.match(r"^(.*?)\s*[：:｜丨|]\s*(.+)$", t)   # 「类别 : 前 vs 后」——非贪婪取第一个冒号/竖线前作类别名
    if not m:
        return None
    label = (m.group(1) or "").strip()
    rest = (m.group(2) or "").strip()
    if not label or _disp_len(label) > 16:            # 无类别名或过长 → 放不下，退出（保守）
        return None
    parts = _DUMBBELL_SEP_RE.split(rest)              # vs/→/-> 分"前 / 后"——须**恰两段**（三段以上如多重对比，退出）
    if len(parts) != 2:
        return None
    a_s, b_s = parts[0].strip(), parts[1].strip()
    am = _DUMBBELL_NUM_RE.search(a_s)                 # 两段各须含一个数字（"约820""今年960"这类带词也认，取其中数字）
    bm = _DUMBBELL_NUM_RE.search(b_s)
    if not am or not bm:
        return None

    def _num(tok):                                    # 取带符号数值：显式负号如实判负（下面会拒掉），全角逗号/正负号都归一
        neg = tok[:1] in "-－−"
        mag = tok.lstrip("+＋-－−").replace(",", "").replace("，", "")
        try:
            v = float(mag)
        except ValueError:
            return None
        return -v if neg else v

    va = _num(am.group(0))
    vb = _num(bm.group(0))
    if va is None or vb is None:
        return None
    if va < 0 or vb < 0:                              # 两值均须非负（负值落不进共享 0 基线量程、连线会画反，如实拒）
        return None
    da = a_s if _disp_len(a_s) <= 10 else am.group(0)
    db = b_s if _disp_len(b_s) <= 10 else bm.group(0)
    return (label, va, vb, da, db)


def _num_unit_runs(val: str, vsz: int, color: str):
    """把"数值[单位]"拆成"大号数字 + 小号单位"的多 run（更像专业大数字：2000 大、亿元小；35 大、% 小）。
    开头不是数字（如"国网·南网"）或没有单位（纯数字）则整体一号字。返回值供 add_text 的 runs 参数直接用。"""
    m = re.match(r"^\s*([+\-]?\d[\d.,]*[+＋]?)\s*(.*)$", val or "")  # 数字段贪婪匹配(带尾随"+"如 1200+)；单位是其后非数字余串(可空)
    if m and m.group(2).strip():
        return [[(m.group(1), vsz, color, True), (m.group(2).strip(), max(12, int(vsz * 0.56)), color, True)]]
    return [(val, vsz, color, True)]


def _fold_subbullets(bullets):
    """把二级要点(level≥1)并入它上面的一级要点，做成"父：子1；子2"——让层级清晰（父当小标题/竖卡标题），
    而不是父子被压平成同级卡。父点是数字卡/条形图则不并(免破坏)；无父的孤儿子点照旧单列。"""
    out = []
    for b in bullets:
        if b.get("level", 0) >= 1 and out and not out[-1].get("stat") and not out[-1].get("bar"):
            ch = (b.get("text") or "").strip()
            if ch:
                p = out[-1]
                sep = "：" if not re.search(r"[：:｜]", p["text"]) else "；"
                p["text"] = p["text"].rstrip("：:；;、 ") + sep + ch
                p["_folded"] = True  # 本条并入了子要点（文字＝父子合并「父：子」）：页内直接编辑**不认它**（改回哪一条含糊），只认未折叠的干净单条
            continue
        out.append(dict(b))
    return out
