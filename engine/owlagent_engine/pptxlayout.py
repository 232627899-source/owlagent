# -*- coding: utf-8 -*-
"""版式族（2026-08-24 从 pptxgen.py 等价拆出·第五族·逐字节未动）：行内 markdown 多 run（_md_line）、封面标签剥离
（_strip_cover_label）、版式编目与别名（_LAYOUT_CATALOG/_LAYOUT_ALIASES/ppt_layout_catalog/ppt_style_catalog）、
逐页版式选定（_decide_layout/annotate_pages_layout）、大纲解析（_parse_outline/coalesce_reparsed_sections）、
deck 级版式雷同自动错开（_diversify_generic_layouts）。
依赖直引 pptparse/pptstyle/pptxtheme/pptxtables/pptxchart（叶模块·零环）。pptxgen 原样再导出（访问面不变·零回归）。"""
import re

from .pptparse import (
    _bar_split, _beforeafter_split, _bullet_split, _curve_split, _disp_len, _dumbbell_split,
    _extract_icon, _fold_subbullets, _gantt_split, _label_split, _looks_person_entry,
    _pct_split, _score_split, _share_split, _stat_split, _waterfall_split,
)
from .pptstyle import _card_h
from .pptxtheme import BODY_CARD_H, CARD_COL_W, CARD_GAP, MAX_BULLETS, _THEMES, _pick_theme, _strip_section_num
from .pptxtables import _extract_tables, _flatten_md_tables, _split_table_rows
from .pptxchart import _CHART_TYPE_ALIAS, _extract_charts
from . import docimages  # T128·四格式嵌图的单一真源（图片正则与占位抽取只此一处）
def _md_line(text: str, sz: int, color: str, base_bold: bool):
    """把一行 bullet 文本按行内 markdown 拆成 add_text 可用的多 run（一段多 run）：
      **粗** → 加粗 run；[文字](url) → 文字（域名）；*斜*/`码`/~~删~~ → 去记号（PPT run 仅有 bold 维度，斜体/代码不另设样式）。
    不改变 b["text"] 本身（拆页/选版式仍按原文长度判断、绝不影响已调好的版式逻辑），只在渲染时把记号变干净。"""
    t = text or ""
    if not any(c in t for c in "*`[~"):
        return [(t, sz, color, base_bold)]  # 无记号 → 原样单 run（绝大多数情况）

    def _lk(m):
        a, u = m.group(1), m.group(2)
        disp = re.sub(r"^https?://", "", u)
        return a + "（" + disp + "）" if u.lower().startswith(("http://", "https://")) and disp not in a else a

    t = re.sub(r"!?\[([^\]]+?)\]\(((?:[^()\s]+|\([^()\s]*\))*)\)", _lk, t)      # 链接 → 文字（域名）
    t = re.sub(r"~~(.+?)~~", r"\1", t)                  # 删除线去记号
    t = re.sub(r"`([^`]+?)`", lambda m: m.group(1).replace("*", chr(0)), t)                 # 行内代码去记号
    t = re.sub(r"(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)", r"\1", t)  # 斜体去记号（避开 **）
    t = re.sub(r"\*\*\*(?!\s)(.+?)(?<!\s)\*\*\*", r"**\1**", t)  # 先把 ***粗斜*** 归一为 **粗**（PPT 仅 bold 维度），免外层星号外泄
    parts, last = [], 0
    for m in re.finditer(r"\*\*(?!\s)(.+?)(?<!\s)\*\*", t):           # **粗体** → 交替 normal/bold run
        if m.start() > last:
            parts.append((t[last:m.start()], sz, color, base_bold))
        parts.append((m.group(1), sz, color, True))
        last = m.end()
    if last < len(t):
        parts.append((t[last:], sz, color, base_bold))
    parts = parts or [(t, sz, color, base_bold)]
    if chr(0) in t:
        parts = [(p[0].replace(chr(0), "*"), p[1], p[2], p[3]) for p in parts]
    return parts




# 封面副标题去标签：提示词让模型「紧跟一行作封面副标题」（纯文本、无标签），故正常产出不受影响；
# 但模型/用户偶尔会写成「副标题：xxx」这种带标签前缀——封面上只该显示 xxx，绝不该把「副标题：」记号也印上去
# （与正文要点同口径：去掉记号、不残留字面）。要求标签后必须紧跟全/半角冒号，故「标题党时代…」这类正文绝不误伤。
_COVER_LABEL_RE = re.compile(r"^\s*(?:封面副标题|副标题|主标题|标题|sub-?title|title)\s*[:：]\s*", re.IGNORECASE)


def _strip_cover_label(s: str) -> str:
    return _COVER_LABEL_RE.sub("", s or "", count=1).strip()


# 版式中文名 / 英文 id / 常见别名 → _decide_layout 的标准版式 id（#331：让大模型按内容**主动指定版式**）。
# 大模型生成 PPT 时，可在某页标题下写一行「版式：价值链 / 布局：蜂巢 / layout: hub」主动点版式；解析时归一到
# 下表标准 id，再由 _decide_layout 做"结构是否适配"校验（不适配则回落自动判定，绝不渲染崩坏版式）。
_LAYOUT_ALIASES = {
    "funnel": "funnel", "漏斗": "funnel", "漏斗图": "funnel", "转化漏斗": "funnel", "销售漏斗": "funnel", "转化路径": "funnel",
    "pyramid": "pyramid", "金字塔": "pyramid", "金字塔图": "pyramid", "层级金字塔": "pyramid",
    "concentric": "concentric", "同心圆": "concentric", "圈层": "concentric", "圈层结构": "concentric", "洋葱模型": "concentric", "洋葱图": "concentric", "环层": "concentric",
    "hub": "hub", "中心辐射": "hub", "辐射": "hub", "辐射图": "hub", "枢纽": "hub", "中枢": "hub", "星型": "hub", "星形": "hub", "辐射式": "hub", "核心辐射": "hub",
    "cycle": "cycle", "循环": "cycle", "闭环": "cycle", "循环图": "cycle", "飞轮": "cycle", "环形": "cycle", "pdca": "cycle", "生命周期": "cycle", "循环迭代": "cycle",
    "venn": "venn", "维恩": "venn", "韦恩": "venn", "文氏图": "venn", "维恩图": "venn", "交集": "venn", "交集图": "venn", "甜蜜点": "venn",
    "orgtree": "orgtree", "org": "orgtree", "组织架构": "orgtree", "架构图": "orgtree", "组织结构": "orgtree", "组织图": "orgtree", "树形": "orgtree", "树形结构": "orgtree", "层级树": "orgtree",
    "chain": "chain", "价值链": "chain", "产业链": "chain", "供应链": "chain", "业务链": "chain", "链条": "chain", "箭头链": "chain", "流程链": "chain", "上下游": "chain",
    "roadmap": "roadmap", "路线图": "roadmap", "里程碑": "roadmap", "大事记": "roadmap", "发展历程": "roadmap", "时间轴": "roadmap", "横向时间轴": "roadmap", "历程": "roadmap",
    "team": "team", "团队": "team", "团队介绍": "team", "人物卡": "team", "管理团队": "team", "核心团队": "team", "成员": "team",
    "hexagon": "hexagon", "hex": "hexagon", "蜂巢": "hexagon", "蜂窝": "hexagon", "六边形": "hexagon", "模块集群": "hexagon", "业务板块": "hexagon",
    "checklist": "checklist", "清单": "checklist", "检查清单": "checklist", "勾选清单": "checklist", "核对清单": "checklist", "任务清单": "checklist", "待办清单": "checklist",
    "beforeafter": "beforeafter", "before_after": "beforeafter", "前后对比": "beforeafter", "对比前后": "beforeafter", "改造前后": "beforeafter", "升级前后": "beforeafter", "前后": "beforeafter",
    "probsolve": "probsolve", "痛点对策": "probsolve", "痛点与对策": "probsolve", "问题与解决": "probsolve", "问题对策": "probsolve", "问题解决": "probsolve", "对症下药": "probsolve",
    "testimonial": "testimonial", "客户评价": "testimonial", "用户评价": "testimonial", "证言": "testimonial", "证言墙": "testimonial", "口碑": "testimonial", "客户口碑": "testimonial",
    "trend": "trend", "看板": "trend", "业绩看板": "trend", "kpi": "trend", "kpi看板": "trend", "增长指标": "trend", "趋势": "trend", "数据看板": "trend",
    "faq": "faq", "问答": "faq", "常见问题": "faq", "常见问答": "faq", "答疑": "faq", "q&a": "faq", "qa": "faq",
    "awards": "awards", "荣誉": "awards", "荣誉资质": "awards", "资质": "awards", "获奖": "awards", "奖项": "awards", "认证": "awards", "荣誉墙": "awards",
    "quadrant": "quadrant", "象限": "quadrant", "四象限": "quadrant", "矩阵": "quadrant", "swot": "quadrant", "四宫格": "quadrant",
    "staircase": "staircase", "阶梯": "staircase", "进阶": "staircase", "台阶": "staircase", "阶梯图": "staircase", "登高": "staircase", "进阶之路": "staircase",
    "compare": "compare", "方案对比": "compare", "套餐": "compare", "套餐对比": "compare", "定价": "compare", "定价对比": "compare", "价目表": "compare", "选型": "compare", "版本对比": "compare",
    "twocol": "twocol", "two_col": "twocol", "双栏": "twocol", "两栏": "twocol", "并列双栏": "twocol", "对照": "twocol", "三栏": "twocol",
    "timeline": "timeline", "时间线": "timeline", "流程": "timeline", "步骤": "timeline", "流程图": "timeline", "步骤图": "timeline",
    "stats": "stats", "数字卡": "stats", "关键数据": "stats", "数据卡": "stats", "指标卡": "stats", "大数字": "stats",
    "bars": "bars", "条形图": "bars", "对比条": "bars", "柱状对比": "bars", "横向条形": "bars",
    "composite": "composite", "复合": "composite", "正文加数字卡": "composite",
    "gauge": "gauge", "仪表盘": "gauge", "环形仪表盘": "gauge", "进度环": "gauge", "环形进度": "gauge", "圆环进度": "gauge", "百分比环": "gauge", "完成度": "gauge", "完成率": "gauge", "达成率": "gauge", "达标率": "gauge",
    "radar": "radar", "雷达图": "radar", "蛛网图": "radar", "蜘蛛图": "radar", "能力雷达": "radar", "能力模型": "radar", "综合评估": "radar", "多维评估": "radar", "多维分析": "radar", "胜任力": "radar", "素质模型": "radar",
    "share": "share", "构成饼图": "share", "占比饼图": "share", "构成图占比": "share", "份额占比": "share", "占比构成": "share",
    "curve": "curve", "趋势曲线": "curve", "走势图": "curve", "增长曲线": "curve", "变化曲线": "curve", "折线趋势": "curve",
    "area": "area", "面积图": "area", "区域图": "area", "累计面积图": "area", "规模面积图": "area", "累计图": "area",
    "gantt": "gantt", "排期": "gantt", "项目排期": "gantt", "进度计划": "gantt", "实施计划": "gantt", "工期": "gantt", "工期安排": "gantt", "时间表": "gantt", "工时安排": "gantt", "施工进度": "gantt",
    # 瀑布图直呼别名——**刻意不含"瀑布/瀑布图"**（护 #341 及甘特那条「瀑布图当未支持词丢弃」的老自检不破；标题含"瀑布"仍自动触发）
    "waterfall": "waterfall", "桥图": "waterfall", "增减图": "waterfall", "盈亏图": "waterfall", "资金流": "waterfall", "收支图": "waterfall", "净额桥": "waterfall", "利润桥": "waterfall", "成本桥": "waterfall",
    # 子弹图直呼别名——"子弹图/子弹"无老自检占用，可直接开别名让大模型主动点用（#331）；再配目标达成条/达标条等自然叫法
    "bullet": "bullet", "子弹图": "bullet", "子弹": "bullet", "目标达成条": "bullet", "达标条": "bullet", "目标对比条": "bullet", "达成条": "bullet",
    # 哑铃图直呼别名——"哑铃/哑铃图/连接点"无老自检占用，可直接开别名让大模型主动点用（#331）；再配连接点图/差距点图等自然叫法
    "dumbbell": "dumbbell", "哑铃": "dumbbell", "哑铃图": "dumbbell", "哑铃对比": "dumbbell", "哑铃对比图": "dumbbell", "连接点": "dumbbell", "连接点图": "dumbbell", "差距点图": "dumbbell",
    "quote": "quote", "引用": "quote", "金句": "quote", "观点": "quote", "结语": "quote", "寄语": "quote",
    "focus": "focus", "聚焦": "focus", "单点": "focus", "大卡": "focus",
    "grid": "grid", "宫格": "grid", "网格": "grid", "卡片宫格": "grid",
    "row": "row", "横排": "row", "三卡": "row", "横排卡": "row",
    "cards": "cards_right", "cards_right": "cards_right", "cards_left": "cards_left", "竖卡": "cards_right", "卡片": "cards_right", "卡片列": "cards_right", "竖排卡片": "cards_right",
    # 卡片·要点扩充（用户 2026-07-10「卡片要点分类太少」）——四类新版式的中文名 + 常见别名
    "numbers": "numbers", "编号要点": "numbers", "编号": "numbers", "编号卡": "numbers", "编号列表": "numbers", "序号要点": "numbers", "序号卡": "numbers", "数字编号": "numbers", "要点编号": "numbers", "逐条编号": "numbers",
    "pillars": "pillars", "支柱要点": "pillars", "支柱": "pillars", "支柱卡": "pillars", "三大支柱": "pillars", "四大支柱": "pillars", "支柱版式": "pillars", "立柱": "pillars",
    "spotlight": "spotlight", "主次聚焦": "spotlight", "主次": "spotlight", "主次卡": "spotlight", "主次要点": "spotlight", "重点聚焦": "spotlight", "一主多次": "spotlight", "焦点要点": "spotlight",
    "iconrows": "iconrows", "图标特性": "iconrows", "图标要点": "iconrows", "特性要点": "iconrows", "图标列表": "iconrows", "特性列表": "iconrows", "图标行": "iconrows", "特性行": "iconrows",
    # 卡片·要点再扩充 10 种（用户 2026-07-11「卡片·要点再加 10 种」）——中文名 + 常见别名
    "featurecards": "featurecards", "特性图卡": "featurecards", "特性卡": "featurecards", "亮点卡": "featurecards", "图标卡片": "featurecards", "图标卡墙": "featurecards",
    "zigzag": "zigzag", "图文交错": "zigzag", "左右交错": "zigzag", "交错图文": "zigzag", "错落图文": "zigzag", "图文流": "zigzag",
    "accentcards": "accentcards", "色带卡片": "accentcards", "色带卡": "accentcards", "边条卡": "accentcards", "彩条卡": "accentcards", "左色带": "accentcards",
    "sidebar": "sidebar", "侧栏要点": "sidebar", "侧栏": "sidebar", "边栏要点": "sidebar", "边栏": "sidebar", "导语清单": "sidebar",
    "ribboncards": "ribboncards", "绶带卡片": "ribboncards", "绶带卡": "ribboncards", "绶带": "ribboncards", "横幅卡": "ribboncards", "标题带卡": "ribboncards",
    "notecards": "notecards", "便签卡": "notecards", "便利贴": "notecards", "便签": "notecards", "贴纸卡": "notecards", "标签卡": "notecards",
    "duolist": "duolist", "双列清单": "duolist", "双栏清单": "duolist", "两列清单": "duolist", "双列勾选": "duolist", "两列要点": "duolist",
    "iconband": "iconband", "图标横条": "iconband", "图标带": "iconband", "图标条": "iconband", "横条图标": "iconband", "图标通栏": "iconband",
    "framecards": "framecards", "边框卡": "framecards", "描边卡": "framecards", "线框卡": "framecards", "极简卡": "framecards", "留白卡": "framecards",
    "statement": "statement", "主张要点": "statement", "主张卡": "statement", "观点主张": "statement", "论点要点": "statement", "立论卡": "statement",
    # 数据·图表再扩充 10 种（用户 2026-07-11「数据·图表再加 10 种」）——中文名 + 常见别名（layout id 刻意避开
    # _CHART_TYPE_ALIAS 的 column/doughnut 与 pptlayout 的 donut geom，用 columnchart/donutchart 不与既有命名相撞）
    "columnchart": "columnchart", "纵向柱状图": "columnchart", "柱状图": "columnchart", "柱形图": "columnchart", "竖条图": "columnchart", "纵向柱形": "columnchart",
    "donutchart": "donutchart", "占比圆环图": "donutchart", "圆环图": "donutchart", "甜甜圈图": "donutchart", "环形占比": "donutchart", "空心饼图": "donutchart",
    "progressbars": "progressbars", "进度条看板": "progressbars", "进度条": "progressbars", "进度看板": "progressbars", "完成度条": "progressbars", "进度清单": "progressbars",
    "lollipop": "lollipop", "棒棒糖图": "lollipop", "棒棒糖": "lollipop", "糖果图": "lollipop", "点棒图": "lollipop",
    "rankbars": "rankbars", "数据排行榜": "rankbars", "排行榜": "rankbars", "排名榜": "rankbars", "榜单": "rankbars", "名次榜": "rankbars",
    "pictograph": "pictograph", "图形单位图": "pictograph", "象形图": "pictograph", "图形计数": "pictograph", "单位图形": "pictograph", "图形化计数": "pictograph",
    "scorecards": "scorecards", "星级评分卡": "scorecards", "评分卡": "scorecards", "星级评分": "scorecards", "打分卡": "scorecards", "星评卡": "scorecards",
    "kpigrid": "kpigrid", "指标矩阵": "kpigrid", "指标磁贴": "kpigrid", "指标墙": "kpigrid", "指标看板阵": "kpigrid", "指标阵": "kpigrid",
    "bignumber": "bignumber", "巨型数字": "bignumber", "超大数字": "bignumber", "大字数据": "bignumber", "醒目数字": "bignumber", "巨数": "bignumber",
    "thermometer": "thermometer", "温度计进度": "thermometer", "温度计": "thermometer", "温度计图": "thermometer", "液柱进度": "thermometer", "注液进度": "thermometer",
    # 对比再扩充 10 种（用户 2026-07-11「对比再加 10 种」）——中文名 + 常见别名（英文 id 均已全库查重、绝不与既有版式/图表/几何词相撞）
    "versus": "versus", "正面对决": "versus", "对决": "versus", "对阵": "versus", "正面交锋": "versus", "两强对决": "versus", "擂台": "versus",
    "proscons": "proscons", "利弊清单": "proscons", "利弊": "proscons", "优劣对比": "proscons", "利与弊": "proscons", "优缺点": "proscons", "好处坏处": "proscons",
    "scalebalance": "scalebalance", "天平权衡": "scalebalance", "天平": "scalebalance", "权衡取舍": "scalebalance", "利益权衡": "scalebalance", "平衡对比": "scalebalance",
    "splitpanel": "splitpanel", "一分为二": "splitpanel", "左右分立": "splitpanel", "分屏对比": "splitpanel", "一体两面": "splitpanel", "分立两栏": "splitpanel",
    "clash": "clash", "针锋相对": "clash", "双向对冲": "clash", "相向而行": "clash", "对撞": "clash", "上下对峙": "clash", "白热化": "clash",
    "comparetable": "comparetable", "对照表": "comparetable", "对比表": "comparetable", "对照表格": "comparetable", "比较表": "comparetable", "对比表格": "comparetable",
    "choicecards": "choicecards", "抉择卡": "choicecards", "抉择": "choicecards", "二选一": "choicecards", "多选一": "choicecards", "选择卡": "choicecards", "决策卡": "choicecards", "选项对比": "choicecards",
    "tiercompare": "tiercompare", "分级对比": "tiercompare", "段位对比": "tiercompare", "等级对比": "tiercompare", "分档对比": "tiercompare", "梯度对比": "tiercompare", "层级对比": "tiercompare",
    "spectrum": "spectrum", "谱系定位": "spectrum", "光谱定位": "spectrum", "连续谱": "spectrum", "区间定位": "spectrum", "谱系对比": "spectrum", "程度谱": "spectrum",
    "tradeoff": "tradeoff", "取舍权衡": "tradeoff", "取舍": "tradeoff", "得失对照": "tradeoff", "有得有失": "tradeoff", "利弊取舍": "tradeoff", "得失账": "tradeoff",
    # 流程·结构再扩充 10 种（用户 2026-07-11「流程·结构再加 10 种」）——中文名 + 常见别名（英文 id 均已全库查重、绝不与既有版式/图表/几何词相撞；刻意不设"网格/矩阵/网络"等已被占用或过泛的裸词，避免歧义）
    "snake": "snake", "蛇形流程": "snake", "蛇形": "snake", "折返流程": "snake", "回环流程": "snake", "s形流程": "snake",
    "swimlane": "swimlane", "泳道流程": "swimlane", "泳道图": "swimlane", "泳道": "swimlane", "分道流程": "swimlane", "角色泳道": "swimlane",
    "fishbone": "fishbone", "鱼骨图": "fishbone", "鱼骨": "fishbone", "因果图": "fishbone", "石川图": "fishbone", "鱼刺图": "fishbone",
    "pipeline": "pipeline", "流水线": "pipeline", "管道流程": "pipeline", "管线": "pipeline", "处理管线": "pipeline", "数据管线": "pipeline",
    "layers": "layers", "分层架构": "layers", "分层": "layers", "架构分层": "layers", "层叠架构": "layers", "协议栈": "layers",
    "gridmatrix": "gridmatrix", "网格矩阵": "gridmatrix", "网格阵": "gridmatrix", "磁贴矩阵": "gridmatrix", "条目矩阵": "gridmatrix", "平铺网格": "gridmatrix",
    "mindmap": "mindmap", "思维导图": "mindmap", "脑图": "mindmap", "心智图": "mindmap", "发散图": "mindmap", "主题发散": "mindmap",
    "network": "network", "关系网络": "network", "网状图": "network", "关系网": "network", "网络图": "network", "关系网状图": "network",
    "phases": "phases", "阶段推进": "phases", "分阶段": "phases", "阶段图": "phases", "阶段柱": "phases", "分期推进": "phases",
    "branch": "branch", "分支决策": "branch", "决策分支": "branch", "分支图": "branch", "条件分支": "branch", "判定分流": "branch",
    # 叙述·收尾再扩充 10 种（用户 2026-07-11「叙述·收尾再加 10 种」）——中文名 + 常见别名（英文 id 均已全库查重、绝不与既有版式/图表/几何词或系统自动页标题词相撞；结尾/目录相关刻意用 gratitude / agendarail 这类"加尾缀"的 id，绝不用裸 thanks/agenda 撞上 _CLOSING_TITLES / _TOC_TITLES 的标题识别词）
    "cta": "cta", "行动号召": "cta", "号召行动": "cta", "行动召唤": "cta", "呼吁行动": "cta", "行动呼吁": "cta",
    "contact": "contact", "联系方式": "contact", "联系我们": "contact", "联络方式": "contact", "联系卡": "contact", "联系信息": "contact",
    "recap": "recap", "要点回顾": "recap", "回顾总结": "recap", "内容回顾": "recap", "要点小结": "recap", "小结回顾": "recap",
    "vision": "vision", "愿景展望": "vision", "愿景": "vision", "未来愿景": "vision", "愿景蓝图": "vision", "远景展望": "vision",
    "story": "story", "故事弧线": "story", "故事线": "story", "叙事弧": "story", "故事曲线": "story", "起承转合": "story",
    "profile": "profile", "人物名片": "profile", "人物介绍": "profile", "个人名片": "profile", "人物简介": "profile", "嘉宾介绍": "profile",
    "manifesto": "manifesto", "宣言主张": "manifesto", "宣言": "manifesto", "主张宣言": "manifesto", "信条主张": "manifesto", "理念宣言": "manifesto",
    "casestudy": "casestudy", "案例剖析": "casestudy", "案例分析": "casestudy", "案例": "casestudy", "案例研究": "casestudy", "案例复盘": "casestudy",
    "agendarail": "agendarail", "议程目录": "agendarail", "议程": "agendarail", "议程安排": "agendarail", "分节导航": "agendarail", "章节索引": "agendarail",
    "gratitude": "gratitude", "致谢收束": "gratitude", "致谢页": "gratitude", "感谢聆听": "gratitude", "谢谢聆听": "gratitude", "感谢页": "gratitude",
}


def _canon_forced(s):
    """把"版式提示"(中文名 / 英文 id / 别名)归一成 _decide_layout 的标准版式 id；认不出→None(回落自动判定)。
    先精确查表；不中再剥尾缀（版式 / 布局 / 图…）二次查表，容忍"价值链版式"这类写法——但仍须落到已知别名，绝不把
    普通正文「版式：选对版式很重要」误当指令（其值归一后非已知别名 → None → 不消费、照常渲染成要点）。"""
    if not s or not isinstance(s, str):
        return None
    key = re.sub(r"[\s　]+", "", s.strip().lower())
    if key in _LAYOUT_ALIASES:
        return _LAYOUT_ALIASES[key]
    key2 = re.sub(r"(版式|布局|版型|样式|风格|图)$", "", key)
    return _LAYOUT_ALIASES.get(key2) if key2 != key else None


# 版式目录（PPT「在线可视化编辑」用）：给前端一份**分组、可挑选**的版式清单——用户逐页看到当前版式，并能从这里
# 换一个版式重渲成原生 .pptx。每项 (id, 中文名, 分组, 缩略图种类)：
#   · id      —— 写回大纲「版式：<id>」的标准版式 id；**必须是 _decide_layout 真能渲的标准 id**（在 _LAYOUT_ALIASES
#                值域内、_canon_forced 能原样往返），绝不给前端一个渲不出的假版式（门禁 test_every_offered_layout…钉死）。
#                首项 id="" ＝「自动（按内容智能选）」：不点版式、交回 _decide_layout 按内容判（大多数页的默认）。
#   · thumb   —— 缩略图种类，取自有限词表（前端据此画统一示意小图，不用逐一手绘 40 种）；新增种类须同步测试词表。
# 只是"可挑选清单"，不改任何渲染逻辑——真正渲染仍走 _decide_layout 唯一真源；此表是它的**面向用户视图**（curated 子集，
# 如 cards_left 是 cards_right 的换向变体、不单列，团队/荣誉等归入「叙述·收尾」）。
_LAYOUT_CATALOG = [
    ("", "自动（按内容智能选）", "自动", "auto"),
    # 卡片·要点：最常用的要点罗列版式
    ("cards_right", "竖排卡片", "卡片·要点", "cards"),
    ("row", "横排卡片", "卡片·要点", "row"),
    ("grid", "卡片宫格", "卡片·要点", "grid"),
    ("focus", "单点聚焦", "卡片·要点", "focus"),
    ("checklist", "勾选清单", "卡片·要点", "bullets"),
    ("composite", "正文＋数字卡", "卡片·要点", "bullets"),
    ("numbers", "编号要点", "卡片·要点", "steps"),
    ("pillars", "支柱要点", "卡片·要点", "pillars"),
    ("spotlight", "主次聚焦", "卡片·要点", "spotlight"),
    ("iconrows", "图标特性", "卡片·要点", "iconrows"),
    # 卡片·要点再扩充 10 种（用户 2026-07-11「卡片·要点再加 10 种」）
    ("featurecards", "特性图卡", "卡片·要点", "iconrows"),
    ("zigzag", "图文交错", "卡片·要点", "row"),
    ("accentcards", "色带卡片", "卡片·要点", "cards"),
    ("sidebar", "侧栏要点", "卡片·要点", "bullets"),
    ("ribboncards", "绶带卡片", "卡片·要点", "cards"),
    ("notecards", "便签卡", "卡片·要点", "grid"),
    ("duolist", "双列清单", "卡片·要点", "bullets"),
    ("iconband", "图标横条", "卡片·要点", "iconrows"),
    ("framecards", "边框卡", "卡片·要点", "cards"),
    ("statement", "主张要点", "卡片·要点", "focus"),
    # 数据·图表：把数字讲清楚
    ("stats", "关键数字卡", "数据·图表", "number"),
    ("trend", "业绩看板", "数据·图表", "number"),
    ("bars", "对比条形图", "数据·图表", "bars"),
    ("curve", "趋势曲线", "数据·图表", "line"),
    ("area", "累计面积图", "数据·图表", "line"),
    ("share", "构成饼图", "数据·图表", "pie"),
    ("gauge", "完成度仪表盘", "数据·图表", "number"),
    ("radar", "能力雷达图", "数据·图表", "radar"),
    ("bullet", "目标达成条", "数据·图表", "bars"),
    ("dumbbell", "哑铃对比图", "数据·图表", "bars"),
    ("waterfall", "增减瀑布图", "数据·图表", "bars"),
    # 数据·图表再扩充 10 种（用户 2026-07-11「数据·图表再加 10 种」）
    ("columnchart", "纵向柱状图", "数据·图表", "bars"),
    ("donutchart", "占比圆环图", "数据·图表", "pie"),
    ("progressbars", "进度条看板", "数据·图表", "bars"),
    ("lollipop", "棒棒糖图", "数据·图表", "bars"),
    ("rankbars", "数据排行榜", "数据·图表", "bars"),
    ("pictograph", "图形单位图", "数据·图表", "number"),
    ("scorecards", "星级评分卡", "数据·图表", "radar"),
    ("kpigrid", "指标矩阵", "数据·图表", "number"),
    ("bignumber", "巨型数字", "数据·图表", "number"),
    ("thermometer", "温度计进度", "数据·图表", "bars"),
    # 对比：两方/多方并列
    ("compare", "方案对比", "对比", "compare"),
    ("twocol", "双栏对照", "对比", "compare"),
    ("beforeafter", "前后对比", "对比", "compare"),
    ("probsolve", "痛点对策", "对比", "bullets"),
    ("quadrant", "四象限矩阵", "对比", "grid"),
    # 对比再扩充 10 种（用户 2026-07-11「对比再加 10 种」）
    ("versus", "正面对决", "对比", "compare"),
    ("proscons", "利弊清单", "对比", "compare"),
    ("scalebalance", "天平权衡", "对比", "compare"),
    ("splitpanel", "一分为二", "对比", "compare"),
    ("clash", "针锋相对", "对比", "compare"),
    ("comparetable", "对照表", "对比", "grid"),
    ("choicecards", "抉择卡", "对比", "compare"),
    ("tiercompare", "分级对比", "对比", "bars"),
    ("spectrum", "谱系定位", "对比", "timeline"),
    ("tradeoff", "取舍权衡", "对比", "compare"),
    # 流程·结构：讲清顺序与关系
    ("timeline", "时间线", "流程·结构", "timeline"),
    ("roadmap", "里程碑路线图", "流程·结构", "timeline"),
    ("gantt", "项目排期甘特图", "流程·结构", "timeline"),
    ("staircase", "阶梯进阶", "流程·结构", "timeline"),
    ("funnel", "转化漏斗", "流程·结构", "funnel"),
    ("pyramid", "层级金字塔", "流程·结构", "funnel"),
    ("cycle", "循环飞轮", "流程·结构", "cycle"),
    ("hub", "中心辐射", "流程·结构", "cycle"),
    ("chain", "价值链", "流程·结构", "timeline"),
    ("concentric", "同心圆圈层", "流程·结构", "cycle"),
    ("venn", "维恩交集图", "流程·结构", "cycle"),
    ("hexagon", "蜂巢板块", "流程·结构", "grid"),
    ("orgtree", "组织架构", "流程·结构", "tree"),
    # 流程·结构再扩充 10 种（用户 2026-07-11「流程·结构再加 10 种」）
    ("snake", "蛇形流程", "流程·结构", "timeline"),
    ("swimlane", "泳道流程", "流程·结构", "timeline"),
    ("fishbone", "鱼骨图", "流程·结构", "tree"),
    ("pipeline", "流水线", "流程·结构", "timeline"),
    ("layers", "分层架构", "流程·结构", "grid"),
    ("gridmatrix", "网格矩阵", "流程·结构", "grid"),
    ("mindmap", "思维导图", "流程·结构", "tree"),
    ("network", "关系网络", "流程·结构", "cycle"),
    ("phases", "阶段推进", "流程·结构", "timeline"),
    ("branch", "分支决策", "流程·结构", "tree"),
    # 叙述·收尾：讲故事、做背书、收口
    ("quote", "金句引用", "叙述·收尾", "focus"),
    ("faq", "常见问答", "叙述·收尾", "bullets"),
    ("testimonial", "客户评价", "叙述·收尾", "focus"),
    ("awards", "荣誉资质", "叙述·收尾", "row"),
    ("team", "团队介绍", "叙述·收尾", "row"),
    # 叙述·收尾再扩充 10 种（用户 2026-07-11「叙述·收尾再加 10 种」）
    ("cta", "行动号召", "叙述·收尾", "focus"),
    ("contact", "联系方式", "叙述·收尾", "row"),
    ("recap", "要点回顾", "叙述·收尾", "bullets"),
    ("vision", "愿景展望", "叙述·收尾", "focus"),
    ("story", "故事弧线", "叙述·收尾", "timeline"),
    ("profile", "人物名片", "叙述·收尾", "focus"),
    ("manifesto", "宣言主张", "叙述·收尾", "bullets"),
    ("casestudy", "案例剖析", "叙述·收尾", "compare"),
    ("agendarail", "议程目录", "叙述·收尾", "bullets"),
    ("gratitude", "致谢收束", "叙述·收尾", "focus"),
]


def _sync_catalog_aliases():
    """目录做唯一真源，把每个「英文 id / 中文名」都补进别名表（只增不覆盖）——让 _canon_forced 一定认得目录里
    的每一项。否则用户 / 大模型照目录名写「版式：关键数字卡 / 项目排期甘特图 / 同心圆圈层…」会归一失败：
      · 长名（>4.5 字）会漏成一张正文卡片——把「版式：X」这条 AI 版式指令泄漏进 PPT 可见内容（用户 2026-07-10
        明令：版式描述是思考过程、绝不能出现在成品里）；
      · 短名（≤4.5 字，如「横排卡片 / 金句引用」）被当未知版式词丢弃、回落自动版式——用户显式点的版式被无视。
    只增不覆盖：绝不动已有的刻意映射（如 waterfall 特意不收裸「瀑布图」、gantt 不收裸「甘特图」以护老自检）；
    键按 _canon_forced 同款归一（去空白 + lower）。目录与别名表就此永不再漂移（门禁 test_every_catalog_name_canon 钉死）。"""
    for cid, cname, _grp, _thumb in _LAYOUT_CATALOG:
        if not cid:
            continue  # 「自动」项无 id，跳过
        for alias in (cid, cname):
            akey = re.sub(r"[\s　]+", "", str(alias).strip().lower())
            if akey and akey not in _LAYOUT_ALIASES:
                _LAYOUT_ALIASES[akey] = cid


_sync_catalog_aliases()

# _decide_layout 会返回的**内部渲染变体** → 归一到目录里的标准 id（供前端高亮"当前版式"、并让中文名友好）。
#   timeline_h（步少且短时的横向阶梯）＝ timeline 的变体；cards_left（换向）＝ cards_right 的变体。
#   只影响"给前端看的版式 id / 名字"，不改任何渲染（annotate 只加注、不写 layout_hint，故绝不把自动换向的页悄悄钉死）。
_LAYOUT_CANON_DISPLAY = {"timeline_h": "timeline", "cards_left": "cards_right"}


def ppt_layout_catalog():
    """返回版式目录（每次都是**独立副本**，前端随便改也污染不到内部表）：[{id, name, group, thumb}, …]。"""
    return [{"id": i, "name": n, "group": g, "thumb": t} for (i, n, g, t) in _LAYOUT_CATALOG]


def ppt_style_catalog():
    """返回命名主题（「风格」）目录（每次都是**独立副本**）：[{name, light, group}, …]，供前端「风格」下拉铺开全部内置主题。
    · name  ＝主题名（下拉选中后把它**原样当 style 回传**，_pick_theme 按名精确命中该主题）；
    · light ＝深浅（True 浅色 / False 深色，仅供前端标注与配图基调参考）；
    · group ＝下拉分组显示用（浅色系 / 深色系）。
    顺序与 _THEMES 一致（具体/强烈在前）。空值项（「自动·留空由系统按内容定」）由前端自行加一条空选项，此表只列真实主题。"""
    return [
        {"name": th["name"], "light": bool(th["light"]),
         "group": ("浅色系" if th["light"] else "深色系")}
        for th in _THEMES
    ]


def _layout_display_name(layout_id):
    """版式 id → 中文名（认不出的 id 原样返回、绝不抛错，兼容前端老数据 / 新引擎混用兜底）。"""
    lid = _LAYOUT_CANON_DISPLAY.get(layout_id, layout_id)
    for (i, n, _g, _t) in _LAYOUT_CATALOG:
        if i == lid:
            return n
    return layout_id or "自动"


def annotate_pages_layout(deck_title, pages):
    """给每页**加注**「真实会用的版式 id + 中文名 + 是否结构锁定」，供前端逐页可视化展示与挑选（返回加注副本，
    绝不写脏输入 pages·§5g 不引入共享可变态）。版式判定**复用 _decide_layout 唯一真源**，故面板显示的版式与
    真正重渲的版式**同源一致**；带原生表格 / 图表的页 locked=True（只让改文字、不许换版式，换了会丢表 / 图）。

    「版式雷同自动错开」也在此复用（与真实渲染循环**同一个** _diversify_generic_layouts）：通用回落页被错开后，
    面板「当前版式」显示的就是真正会渲出来的那个，编辑器所见＝成品所得（§改一处先摸全链·两处口径一致）。"""
    _variety = _diversify_generic_layouts(pages)  # deck 级错开覆盖（与渲染循环同源）：通用页给标准 id、其余 None
    out = []
    for i, pg in enumerate(pages or []):
        if not isinstance(pg, dict):
            out.append(pg)  # 容错：非 dict 原样带过、绝不吞页
            continue
        np = dict(pg)  # 浅拷贝：只加注顶层字段，bullets 等原样引用、不改内容
        try:
            lid_raw = _decide_layout(np.get("title") or "", np.get("bullets") or [],
                                     forced=(np.get("layout_hint") or _variety[i]))[0]
        except Exception:  # noqa: BLE001  内容再离谱也不许让面板崩，兜底成"自动"
            lid_raw = ""
        lid = _LAYOUT_CANON_DISPLAY.get(lid_raw, lid_raw)
        np["layout"] = lid
        np["layout_name"] = _layout_display_name(lid)
        np["locked"] = bool(np.get("tables") or np.get("charts") or np.get("table") or np.get("chart")
                            or np.get("images") or np.get("image"))  # T128：有图页同表格页——只让改文字、不许换版式
        out.append(np)
    return out


# 版式描述里表"同义/并列"的分隔符（斜杠家族 / 顿号 / 竖线）——模型常把一个版式写成"蜂巢/六边形"这种同义并列。
#   **刻意不含**句读逗号句号（，。,.）：那是成句正文的标志，含它就该保留当正文（如"图表，要清晰"），绝不当分隔符。
_LAYOUT_WORD_SEP_RE = re.compile(r"[/／、｜|]")


def _looks_like_layout_word(x) -> bool:
    """『版式：X』里 X 没归一成已知版式 id 时，判断它是否**一个"版式名尝试"**（含模型写的"同义并列"，
    如 蜂巢/六边形、象限/矩阵、时间线/流程，或带缩写的 EBAF结构；也含 图表 / 风车图 / 陀螺图 等拼错或暂不
    支持的虚构版式名）——是则把这条指令**消费丢弃、回落自动版式**，绝不把它整行漏成一张正文卡片（用户 2026-07-10：
    这类版式描述是 AI 的思考过程、绝不能出现在 PPT 可见内容里；#341 也是同一漏法）。而"选对版式很重要"这类
    **成句正文**返回 False、照旧 falls-through 保留（§5d 绝不丢数据，见 test_bogus_directive_not_swallowed）。

    判据：按**同义分隔符**（/／、｜|）先拆成若干段，**每一段**都得像版式名——去空白后不含任何空白/句读、
    且显示长度 ≤4.5（版式名都很短：图表 2、风车图 3、EBAF结构≈4.2；而"要选对版式"=5、"选对版式很重要"=7
    均落在正文侧、保留）。只要有一段不像（过长、或含句读/空白），整条就当正文保留、绝不误吞（连"图表，要清晰"
    这种含句读逗号的成句也照旧保留——逗号句号不当分隔符，只有 /／、｜| 这类"同义/并列"符号才拆）。"""
    if not x or not isinstance(x, str):
        return False
    parts = [p.strip() for p in _LAYOUT_WORD_SEP_RE.split(x.strip())]
    parts = [p for p in parts if p]
    if not parts:
        return False
    for t in parts:
        if re.search(r"[\s　，。！？；：,.!?;:]", t):  # 某段含空白或句读 → 更像正文，整条保留
            return False
        if _disp_len(t) > 4.5:                          # 某段过长 → 不是版式名尝试，整条保留
            return False
    return True


def _decide_layout(pg_title, points, layout="cards_right", forced=None, continuation=False):
        """版式判定·**唯一真源**（#329）：纯函数 (pg_title, points, 轮换 layout 提示) →
        (layout, stat_items, bar_items, paras, _q0)。render_content_page 与 _parse_outline 拆页器
        **共用此判定**，杜绝"两处各判一套、长内容的特殊版式(象限/时间线/双栏/清单/问答…)被误当
        竖卡按高度拆成延续页"（#329 修复的 SWOT 四象限被拆两页之类）。无副作用、不改 points。
        continuation=True 表示"本页是拆页延续页（非本节首页）"：此时**落单的一条**不该被放大成
        "聚焦大字"——那只是被高度挤下来的余量、不是刻意的单点强调，按普通竖卡出、与同节前页观感一致
        （#626）。缺省 False（拆页判定 / 面板注记等**整节**判定时都当"首页"，行为逐字节零回归）。"""
        n = len(points)
        short = all(_disp_len(p["text"]) <= 26 for p in points) if points else True
        stat_items = [p["stat"] for p in points if isinstance(p, dict) and p.get("stat")]
        is_stats = n >= 2 and len(stat_items) == n  # 整页都是数字卡才走，绝不丢非数字卡的要点
        bar_items = [p["bar"] for p in points if isinstance(p, dict) and p.get("bar")]
        is_bars = n >= 2 and len(bar_items) == n     # 整页都是"标签=数值" → 对比条形图
        # 条形图要各项**同单位**才能在同一归一化轴上比长短；单位混杂（如 0.8秒／1200条／99.2%）时，
        # 小值会被压成几乎看不见的短条、误导观感 → 改判为"各自独立的大数字卡"（数字卡无横向比例、各说各的）。
        if is_bars:
            _bar_units = {re.sub(r"^\s*[+\-]?[0-9.]+\s*", "", _d).strip() for (_l, _v, _d) in bar_items}
            if len(_bar_units) > 1:
                stat_items = [(_d, _l) for (_l, _v, _d) in bar_items]
                is_stats, is_bars = True, False
        # 流程/步骤页：标题含"流程/步骤/阶段/路线图/历程…"，或每条都以序号("第一步/①/1.")开头 → 走竖向时间线（3~6 步）。
        _ord_re = r"^\s*(第[一二三四五六七八九十百零0-9]+\s*[步阶段节]|[0-9]+\s*[\.、)]|[①②③④⑤⑥⑦⑧⑨⑩]|step\s*[0-9])"
        _all_ord = n >= 3 and all(re.search(_ord_re, (p.get("text") or ""), re.I) for p in points if isinstance(p, dict))
        is_timeline = (3 <= n <= 6) and (_all_ord or bool(re.search(r"流程|步骤|阶段|路线图|路线|历程|时间线|时间轴|进程|路径|步走|环节|工作流|实施步|推进步", pg_title or "")))
        # 步骤少(≤4)且每步短(≤18 显示字) → 走**横向**阶梯时间线（铺满宽屏、与竖向时间线轮换避免单调）；步骤多或步文长仍走竖向，免挤。
        is_timeline_h = is_timeline and n <= 4 and all(_disp_len(p.get("text", "")) <= 18 for p in points if isinstance(p, dict))
        # 引用/金句页（观点聚焦）：单条内容，且标题是"结语/寄语/金句/观点…"或这句被引号包裹 → 走引用版式（纯增量、不碰普通单点 focus）。
        _q0 = points[0] if (n == 1 and points and isinstance(points[0], dict)) else None
        is_quote = (n == 1) and bool(_q0) and (not _q0.get("stat")) and (
            bool(re.match(r'^\s*[「『“"\'【]', _q0.get("text") or ""))
            or bool(re.search(r"金句|观点|结语|寄语|愿景|理念|箴言|引言|题记|名言|卷首|心声|感言|结束语", pg_title or ""))
        )
        # 对比/并列双栏：恰好 2 条，且标题含"对比/对照/两种/二者…"或两条都是"标签：说明" → 走双栏对照（纯增量、不碰普通 2 条竖卡）。
        # 全部"标签：说明"结构 → 并列对照（2 项=双栏、3 项=三栏，各列鎏金小标题+正文）。标签结构本就工整、3 窄列也不挤。
        _all_labeled = bool(points) and all(_label_split(p.get("text", ""))[0] for p in points if isinstance(p, dict))
        is_twocol = (
            (n == 2 and (bool(re.search(r"对比|对照|对决|区别|差异|两种|二者|优劣|新旧|抉择|孰优|vs|pk", pg_title or "", re.I)) or _all_labeled))
            or (n == 3 and _all_labeled)
        )
        # 象限/四宫格矩阵：恰好 4 项且标题点名"象限/矩阵/SWOT/四大维度…" → 2×2 矩阵（中央鎏金十字轴），
        # 比平铺宫格更有"矩阵"语义。纯增量：只截走"明说矩阵"的 4 项内容，其余 4 项照旧走宫格、零回归。
        is_quadrant = (n == 4 and bool(re.search(r"象限|矩阵|SWOT|四宫格|四大维度|四个维度|波士顿|四维度", pg_title or "", re.I)))
        # 阶梯进阶：3~5 项且标题点名"进阶/升级/阶梯/晋级/三级跳…"(非时间线词) → 上升楼梯（步步登高）。
        # 纯增量：时间线词(流程/步骤/路线图)仍在前优先走时间线；这里只截"明说进阶/登高"的内容，其余照旧。
        is_staircase = ((3 <= n <= 5) and bool(re.search(r"阶梯|进阶|升级|跃迁|台阶|晋级|三级跳|攀升|登顶|拾级|进化之路|步步高", pg_title or "")))
        # 漏斗 / 金字塔（用户 2026-06-24·版式库扩充 F2-2）：标题明说"漏斗/转化路径/转化流程"或"金字塔/层级结构"且 3~6 段
        #  → 梯形带堆叠（漏斗逐级收敛、金字塔逐级扩展）。**锚在明确的标题词上**，绝不误伤普通页；最高优先（标题词＝最强意图）、零回归。
        is_funnel = (3 <= n <= 6) and bool(re.search(r"漏斗|转化路径|转化链路|转化流程|转化旅程|获客转化", pg_title or ""))
        is_pyramid = (3 <= n <= 6) and bool(re.search(r"金字塔|层级结构|层次结构|金字塔模型|马斯洛|需求层次|层级模型", pg_title or ""))
        # 中心辐射（用户 2026-06-24·版式库扩充 F2-2）：标题明说"以X为中心/为核心、X枢纽/中枢、辐射、生态圈、
        #  一核多元/多翼、众星拱月、轮辐/星型"且 3~6 项 → 核心+周边的辐射拓扑。**锚在明确的辐射类标题词上**，
        #  刻意避开泛"核心"二字——"核心优势/核心能力"等清单页照旧走宫格/竖卡，零回归。
        is_hub = (3 <= n <= 6) and bool(re.search(
            r"中心辐射|核心辐射|辐射式|辐射型|辐射网络|枢纽|中枢|轮辐|星型|众星拱月|一核多元|一核多翼|生态圈|"
            r"以.{1,8}为中心|以.{1,8}为核心|围绕.{1,8}(?:展开|布局|构建|协同|打造)", pg_title or ""))
        # 循环 / 闭环（用户 2026-06-24·版式库扩充 F2-2）：标题明说"循环/闭环/飞轮/PDCA/生命周期/循环迭代…"且 3~6 段
        #  → 环形节点 + 带箭头连线首尾相接（周而复始）。**锚在明确的循环类标题词上**——刻意避开泛"周期"二字
        #  （"本周期/账期"等不误触）；与中心辐射(核心+周边)关键词互斥，零回归。
        is_cycle = (3 <= n <= 6) and bool(re.search(
            r"循环|闭环|飞轮|PDCA|戴明环|生命周期|迭代循环|循环迭代|价值循环|正向循环|良性循环|增长循环|"
            r"周而复始|循环往复|生生不息", pg_title or "", re.I))
        # 同心圆 / 圈层（用户 2026-06-24·版式库扩充 F2-2）：标题明说"圈层/同心圆/核心圈/洋葱模型/由内而外…"且 3~5 段
        #  → 层层向外包裹的同心圆带（核心圈→外圈）。**锚在明确的圈层类标题词上**——避开泛"层/核心"（与金字塔的层级、
        #  中心辐射的核心关键词都互斥），零回归。
        is_concentric = (3 <= n <= 5) and bool(re.search(
            r"圈层|同心圆|核心圈|圈层结构|圈层运营|洋葱模型|洋葱圈|由内而外|内外圈|三圈层|四圈层|环层|层层包裹|向外扩展", pg_title or ""))
        # 维恩 / 交集（用户 2026-06-24·版式库扩充 F2-2）：标题明说"交集/维恩/共同点/交叠/甜蜜点…"且恰好 2~3 段
        #  → 2~3 个半透明圆相互交叠（交叠处加深＝交集）。**锚在明确的交集类标题词上**——避开泛"交叉/重叠/结合"
        #  （"交叉销售/结合实际"等不误触），与其它版式关键词全互斥，零回归。
        is_venn = (2 <= n <= 3) and bool(re.search(
            r"交集|维恩|韦恩|文氏图|venn|共同点|共通点|交叠|重叠领域|重叠区|交叉领域|交汇点|甜蜜点|sweet ?spot|共识区|最大公约数",
            pg_title or "", re.I))
        # 组织架构 / 树形层级（用户 2026-06-24·版式库扩充 F2-2）：标题明说"组织架构/团队架构/治理结构/股权结构/
        #  汇报关系/组织图…"且 2~6 段 → 顶部根节点 + 自上而下肘形连线分叉到一排子节点（树形分级）。**锚在明确的
        #  组织/架构类标题词上**——刻意不含"层级结构"(那是金字塔、且金字塔在前)，与其它版式关键词全互斥，零回归。
        is_orgtree = (2 <= n <= 6) and bool(re.search(
            r"组织架构|组织结构|团队架构|公司架构|集团架构|部门架构|事业部架构|管理架构|治理结构|股权结构|"
            r"汇报关系|上下级关系|上下级|组织图|组织树|树形结构", pg_title or ""))
        # 方案 / 定价对比（用户 2026-06-24·版式库扩充 F2-2）：标题明说"套餐/定价/价目表/版本对比/方案对比/选型/
        #  竞品对比…"且 2~4 段 → 并排方案列（价目表 / 选型表式）。**锚在明确的套餐/定价/对比类标题词上**——刻意
        #  避开光秃秃的"对比"二字（"新旧对比"等两段页仍走双栏），与其它版式关键词错开；**须排在 is_twocol 之前**
        #  （否则带标签的 2~3 段会先被双栏截走），零回归。
        is_compare = (2 <= n <= 4) and bool(re.search(
            r"套餐|定价|价目表|价格表|资费|收费标准|价位|档位|订阅方案|会员等级|选型|"
            r"版本对比|方案对比|产品对比|功能对比|配置对比|价格对比|套餐对比|竞品对比|服务对比|权益对比|版本选择|套餐选择",
            pg_title or ""))
        # 流程箭头链 / 价值链（用户 2026-06-24·版式库扩充 F2-2）：标题明说"价值链/产业链/供应链/业务链/上下游/
        #  链条…"且 3~6 段 → 首尾相扣的横向箭头链（环节逐级传递）。**锚在明确的"X链/上下游"类标题词上**——刻意避开
        #  漏斗的"转化链路"、循环的"价值循环"（用"链/链条/上下游"而非"链路/循环"），与组织架构的"上下级"(级≠游)、
        #  中心辐射的"生态圈"(圈≠链)亦不撞；放在时间线 / 双栏 / 数字卡之前，保证"供应链的五大环节"走横向箭头链而非
        #  竖向时间线 / 宫格，零回归。
        is_chain = (3 <= n <= 6) and bool(re.search(
            r"价值链|产业链|供应链|业务链|服务链|创新链|生态链|资金链|人才链|供需链|"
            r"价值链条|产业链条|供应链条|上下游|链条", pg_title or ""))
        # 里程碑路线图 / 横向时间轴（用户 2026-06-24·版式库扩充 F2-2）：标题明说"里程碑/大事记/发展历程/成长之路/
        #  历史沿革/创业历程…"且 3~6 段 → 一条横轴 + 菱形里程碑节点 + 上下交替的"年份 + 事件"卡片（编年体大事记）。
        #  **锚在明确的编年体里程碑标题词上**——刻意只收"发展历程/成长历程"这类强编年词，光秃秃的"路线图/历程"仍留给
        #  竖向流程时间线（保守、零回归）；与价值链(链≠程)、流程步骤(步骤页无这些词)错开；**放在 is_timeline 之前**，
        #  保证"公司发展历程"走横向里程碑轴而非竖向"第一步/第二步"步骤时间线。
        is_roadmap = (3 <= n <= 6) and bool(re.search(
            r"里程碑|大事记|发展历程|成长历程|创业历程|奋斗历程|光辉历程|心路历程|品牌历程|"
            r"成长之路|发展之路|发展之旅|发展史|发展历史|历史沿革|发展沿革", pg_title or ""))
        # 团队介绍 / 人物卡（用户 2026-06-24·版式库扩充 F2-2）：标题点名"核心团队/管理团队/创始团队/专家顾问/
        #  团队介绍/管理层/领导班子…"且 2~6 段、**且多数条目是真·人名册**（"姓名：头衔"、姓名 2~4 字且首字为常见
        #  姓氏）→ 一排人物卡（圆头像章 + 姓名 + 头衔 + 简介）。**双层门控＝标题关键词 + 内容像人名册**：把"管理团队
        #  职责 / 团队建设原则"这类**论述页**（同含"团队"但条目头是"决策/原则"等普通名词、首字非姓氏）挡在外，绝不
        #  误做成头像卡；放在前置图式块、先于宫格 / 双栏 / 数字卡，保证"核心团队"走人物卡而非光秃宫格。
        _person_hits = sum(1 for p in points if isinstance(p, dict) and _looks_person_entry(p.get("text", "")))
        is_team = (
            (2 <= n <= 6)
            and bool(re.search(
                r"核心团队|管理团队|创始团队|高管团队|专家团队|顾问团队|讲师团队|讲师团|主创团队|领导团队|"
                r"团队介绍|团队成员|核心成员|核心骨干|管理层|高管介绍|领导班子|专家顾问|师资力量|师资团队",
                pg_title or ""))
            and _person_hits >= max(2, n - 1)
        )
        # 六边形蜂巢 / 模块集群（用户 2026-06-24·版式库扩充 F2-2）：标题点名"蜂巢/蜂窝/六边形/业务板块/
        #  功能模块/能力集群/生态集群…"且 3~6 段 → 互锁六边形蜂巢带（鎏金/铜橙交替 + 居中标签）。给"并列又
        #  彼此咬合的板块/模块"这类内容，比光秃宫格更"模块化/集群"。**刻意不含"矩阵/象限/SWOT"**（让 4 项矩阵走
        #  象限十字轴、互不抢）；放前置图式块，先于宫格 / 双栏 / 数字卡。
        is_hex = (3 <= n <= 6) and bool(re.search(
            r"蜂巢|蜂窝|六边形|业务板块|核心板块|业务版块|核心版块|功能模块|核心模块|产品模块|服务模块|技术模块|"
            r"业务模块|能力模块|业务集群|能力集群|服务集群|生态集群|产品集群|技术集群", pg_title or ""))
        # 检查清单 / 实施清单（用户 2026-06-24·版式库扩充 F2-2）：标题点名"检查清单/实施清单/行动清单/验收清单/
        #  注意事项…"且 3~7 段 → 逐行勾选清单（鎏金勾选框 + ✓ + 条目）。给"可逐条核对落实"的内容，比光秃宫格更
        #  "核对/落实"。**只收明确的清单/核对/事项词**（不收光秃"要点/优势"，避免泛词把普通宫格页截走）；放前置图式块，
        #  先于宫格/双栏/数字卡。
        is_checklist = (3 <= n <= 7) and bool(re.search(
            r"检查清单|核对清单|实施清单|落地清单|行动清单|准备清单|上线清单|验收清单|自查清单|待办清单|任务清单|"
            r"工作清单|交付清单|配置清单|检查表|核对表|自查表|检查项|核对项|行动项|待办事项|准备事项|注意事项", pg_title or ""))
        # 前后对比（用户 2026-06-24·版式库扩充 F2-2）：标题点名"改造前后/优化前后/升级前后/前后对比…" → 左右
        #  双面板 + 中间右向箭头（左沉静、右高亮，示"由暗转亮 = 提升"）。给"转变 / 改善"叙事，比通用双栏的等量并列
        #  更"前后改观"。**恰好两段(1 前 + 1 后)**，或 **#337：能按「前/后」标签分成两非空组(多对多·2 前 + 2 后…)**
        #  才触发（都不满足则不触发、照旧走双栏/宫格）；放前置图式块，先于通用双栏。
        is_beforeafter = bool(re.search(
            r"前后对比|对比前后|改造前后|优化前后|升级前后|改版前后|改进前后|实施前后|使用前后|改革前后|整改前后|"
            r"治理前后|上线前后|变革前后|转型前后", pg_title or "")) and (
            n == 2 or _beforeafter_split(points) is not None)
        # 痛点 → 解决方案配对（用户 2026-06-24·版式库扩充 F2-2）：标题点名"痛点与对策/问题与解决/挑战与应对…"且
        #  2~5 段、**每段都带冒号**(痛点：对策，成对) → 逐行"痛点卡 → 对策卡"映射表。给销售/方案叙事"对症下药"，
        #  比通用双栏更"问题—对策"。**全段成对才触发**（任一段没冒号则回落双栏/宫格，绝不出现空对策卡）；用专有复合
        #  词(不收光秃"解决方案/问题/痛点"避免泛词误判)；放前置图式块，先于通用双栏。
        _pair_ct = sum(1 for p in points if isinstance(p, dict) and _label_split(p.get("text", ""))[0])
        is_probsolve = (2 <= n <= 5) and (_pair_ct == n) and bool(re.search(
            r"痛点与对策|痛点对策|痛点与解决|痛点解决|痛点与方案|痛点方案|问题与对策|问题对策|问题与解决方案|"
            r"问题与方案|问题与应对|难题与对策|难题破解|挑战与对策|挑战与应对|挑战与对应", pg_title or ""))
        # 客户评价 / 证言墙（用户 2026-06-24·版式库扩充 F2-2）：标题点名"客户评价/用户反馈/客户证言/客户口碑…"且
        #  2~4 段 → 并排评价卡（大号鎏金引号「 + 客户原话 + 可选署名）。给销售/品牌页"客户怎么说"的真人背书，比光秃
        #  宫格更可信。**只收明确的评价/反馈/证言/口碑词**（不收泛"案例/故事"，避免把叙事页截走）；放前置图式块，
        #  先于宫格/双栏/数字卡。
        is_testimonial = (2 <= n <= 4) and bool(re.search(
            r"客户评价|用户评价|客户证言|用户证言|客户反馈|用户反馈|客户口碑|用户口碑|客户好评|客户心声|用户心声|"
            r"客户怎么说|客户评说|客户寄语|客户见证|合作伙伴评价|客户心得", pg_title or ""))
        # KPI 增长指标 / 业绩看板（用户 2026-06-24·版式库扩充 F2-2）：标题点名"业绩看板/经营看板/增长指标/业绩增长/KPI…"
        #  且 2~5 段、**每段冒号成对**(指标：数值+趋势)、**至少一段带涨跌词** → 一排"指标看板卡"(指标名 + 大数值 + 升/降
        #  箭头趋势条)。给经营/销售页"数字 + 涨跌"的看板感，比光秃数字卡多了趋势方向。**全段成对 + 含趋势信号才触发**
        #  （任一缺失则回落数字卡/双栏）；只收明确的看板/增长/KPI 词（不收光秃"指标/数据"，避免把普通数字卡页截走）；
        #  放前置图式块，先于数字卡/双栏。
        _trend_re = re.compile(r"增长|上升|提升|增加|提高|攀升|回升|下降|降低|减少|下滑|回落|缩减|下跌|同比|环比|↑|↓|涨|跌")
        _trend_sig = sum(1 for p in points if isinstance(p, dict) and _trend_re.search(p.get("text", "")))
        is_trend = (2 <= n <= 5) and (_pair_ct == n) and (_trend_sig >= 1) and bool(re.search(
            r"业绩看板|经营看板|增长看板|数据看板|指标看板|业务看板|核心看板|业绩快报|经营快报|"
            r"业绩增长|增长指标|增长数据|经营指标|KPI看板|KPI指标|KPI", pg_title or ""))
        # 常见问答 / FAQ（用户 2026-06-24·版式库扩充 F2-2）：标题点名"常见问题/问答/答疑/FAQ…"且 2~5 段、**过半段带问号**
        #  → 纵向堆叠的问答卡（每张＝「问」铭牌 + 问题加粗 + 铜橙强调条 + 解答正文）。给产品/销售页末尾的"常见问题"答疑，
        #  比光秃要点更像一问一答。每条按**首个问号**拆"问题/解答"。**过半带问号才触发**（确是问答页，否则回落要点页）；
        #  只收明确的问答/答疑/FAQ 词（不抢"问题与对策"等痛点对策页——那是专有复合词、且需冒号成对）；放前置图式块。
        _q_ct = sum(1 for p in points if isinstance(p, dict) and re.search(r"[？?]", p.get("text", "")))
        is_faq = (2 <= n <= 5) and (_q_ct >= max(1, (n + 1) // 2)) and bool(re.search(
            r"常见问题|常见问答|常见疑问|问答环节|有问必答|疑问解答|问题解答|答疑解惑|答疑|您可能关心|"
            r"你可能关心|大家关心的问题|FAQ|Q&A|Q＆A", pg_title or ""))
        # 荣誉资质 / 获奖认证墙（用户 2026-06-25·版式库扩充 F2-2）：标题点名"荣誉资质/获奖/认证…"且 2~5 段
        #  → 并排"奖章卡"（鎏金圆盘 + 五角星徽 + 奖项名 + 颁发方/年份）。给企业/品牌页的"荣誉资质/获奖认证"，比光秃要点更有权威背书感。
        #  每条按冒号拆"奖项名：颁发方/年份"。只收明确的荣誉/资质/获奖/认证复合词（不收光秃"认证/资质/产品认证流程"等流程页）；放前置图式块。
        is_awards = (2 <= n <= 5) and bool(re.search(
            r"荣誉资质|资质荣誉|荣誉与资质|获奖情况|获奖记录|获奖经历|所获荣誉|主要荣誉|重要荣誉|荣誉奖项|"
            r"荣誉证书|荣誉墙|权威认证|行业认证|资质认证|认证资质|企业资质|获得奖项|获奖荣誉|核心资质", pg_title or ""))
        # 完成度 / 达成率 环形仪表盘（版式库扩充·纯新增·零回归）：标题点名"完成度/达成率/目标达成…"且**每一段都是
        #  "标签 + 百分比(0..100%)"** → 并排"环形进度表盘"（浅色底环 + 鎏金进度弧 + 圆心大号百分比 + 下方标签）。给
        #  "区域达成率/项目完成度/KPI 完成情况"这类**清一色百分比**的页，比数字卡更直观地把"完成了多少"画成一圈进度。
        #  **双闸门控**：①标题含仪表盘关键词 ②全段可拆成百分比——关键词与所有既有 is_X 完全不相交，且置于 stats/bars/
        #  composite 之前，仅拦截"标题点名 + 清一色百分比"的页；任何不含这些关键词的页原样走老逻辑，逐字节不变。
        _gauge_ct = sum(1 for p in points if isinstance(p, dict) and _pct_split(p.get("text", "")))
        is_gauge = (2 <= n <= 5) and (_gauge_ct == n) and bool(re.search(
            r"完成度|完成率|达成率|达标率|目标达成|达成情况|完成情况|完成进度|达成进度|完成占比|进度概览", pg_title or ""))
        # 能力雷达图：一页 3~8 个"维度 + 分值"（"沟通能力 8""专业技术 9分"）→ 画成原生蛛网/雷达图，一眼看清多维长短板。
        #  "综合能力评估/胜任力模型/多维评估"这类多维评分页，比逐条要点更直观。**双闸门控**：①标题含能力模型/综合评估类词
        #  ②全段可拆成分值(非百分比)——关键词与所有既有 is_X 及完成度环完全不相交，置于 stats/bars 之前，仅拦"标题点名 +
        #  清一色分值"的页；不含这些关键词或掺了百分比/非分值的页原样走老逻辑，逐字节不变。
        _radar_ct = sum(1 for p in points if isinstance(p, dict) and _score_split(p.get("text", "")))
        is_radar = (3 <= n <= 8) and (_radar_ct == n) and bool(re.search(
            r"能力模型|能力评估|能力雷达|综合评估|综合评分|综合能力|胜任力|素质模型|素质评估|多维评估|多维分析|能力画像",
            pg_title or ""))
        # 构成饼图：一页 2~8 个"类别 + 占比/数值"（"华东 35%""线上 60"）→ 画成原生饼图，一眼看清各部分占整体多少。
        #  "市场份额/收入构成/客户构成/占比分布"这类部分-整体页，比逐条列数更直观。**双闸门控**：①标题含占比/构成/
        #  份额类词 ②全段可拆成正数值——关键词与所有既有 is_X 不相交；与完成度环(gauge 只认"完成占比/达成"等完成度语义)
        #  刻意**分工**：gauge 在本级联更前，故"完成占比"仍归环形仪表盘、纯"市场占比"才走饼图。置于 stats/bars 之前，
        #  仅拦"标题点名 + 清一色类别数值"的页；不含这些词或掺了非数值的页原样走老逻辑、逐字节不变。
        _share_ct = sum(1 for p in points if isinstance(p, dict) and _share_split(p.get("text", "")))
        is_share = (2 <= n <= 8) and (_share_ct == n) and bool(re.search(
            r"占比|构成|份额|组成|比重|构比", pg_title or ""))
        # 趋势折线图：一页 3~12 个"时段 + 数值"（"1月 120""Q1 320"）→ 画成原生折线图，一眼看清某指标随时间怎么走。
        #  "月度/季度/年度趋势·增长走势"这类时间序列页，比一排数字或柱子更能看清走向。**三闸门控**：①标题含趋势/走势/
        #  曲线/走向类词 ②全段可拆成时段数值 ③**该页尚未成数字卡**（not is_stats）——关键词与所有既有 is_X 不相交；
        #  与数字卡刻意**分工·折线绝不抢数字卡**：整页已被拆成数字卡的页（如"Q1：2800 万"带冒号+单位、_stat_split 认作
        #  大数字卡）仍走数字卡、逐字节不变，折线只接手那些"裸时段数值、并未成卡"的时间序列页（如"1月 120"空格分隔）；
        #  与 KPI 业绩看板亦**分工**：看板收"指标：数值+涨跌词"成对卡（尾带涨跌词故不被 _curve_split 收）、且更前。
        #  故既有数字卡页 / 看板页绝不被折线抢走。置于 stats/bars 之前，仅拦"标题点名 + 清一色裸时段数值"的页。
        _curve_ct = sum(1 for p in points if isinstance(p, dict) and _curve_split(p.get("text", "")))
        is_curve = (3 <= n <= 12) and (_curve_ct == n) and (not is_stats) and bool(re.search(
            r"趋势|走势|曲线|走向", pg_title or ""))
        # 累计 / 规模面积图：一页 3~12 个"时段 + 数值"（"2020年 300""Q1 1200"）→ 画成原生面积图（填充色块），一眼看清
        #  某体量随时间"攒到多大"。与折线图**同形不同意**：折线看"怎么走·方向"（趋势/走势），面积看"量级·累计到多少"
        #  （累计/规模/存量）——**复用 _curve_ct 同一套"时段+数值"计数**（形状全同），仅靠标题关键词把两者干净分派；折线
        #  在本级联更前，故同含两类词的页归折线。同样**三闸门控**：标题含累计/规模类词 + 全段可取值 + **未成数字卡**
        #  （not is_stats·面积绝不抢数字卡）。关键词与所有既有 is_X 不相交；置于 stats/bars 之前，不含这些词的页逐字节不变。
        is_area = (3 <= n <= 12) and (_curve_ct == n) and (not is_stats) and bool(re.search(
            r"累计|累积|规模|存量|体量|总量", pg_title or ""))
        # 甘特图 / 项目排期：一页 2~8 个"任务：起-止工期"（"需求调研：第1-2周""开发：3月-6月"）→ **用形状画**成横向工期条，
        #  各条按起止落在**共享时间轴**上（起点错开体现先后、条长即工期、并行任务上下对齐一眼看清）。给"项目排期/进度计划/
        #  实施计划/工期安排/施工进度/时间表"类内容用，比一排文字更看清先后与并行。**双闸门控**：①标题含甘特/排期/工期/
        #  计划类词 ②全段可拆成"任务：起-止区间"（_gantt_split：含区间连接符 + 前两个数字 + 止>起）——关键词与所有既有 is_X
        #  **不相交**（甘特/排期/工期/项目计划/进度计划/实施计划/施工进度/时间表/工时安排/排产，均非时间线的"流程/步骤/阶段/
        #  时间线/时间轴"）；且甘特行用**冒号**（非"="故不被条形图截、非空格时段故不被折线截）。**刻意不加 not is_stats**：
        #  甘特行带冒号，任务名含数字时经 _parse_outline 或会被 _stat_split 挂成数字卡（is_stats=True）——但本判定在级联里
        #  **排在 is_stats 之前**，靠次序取胜（这正是与折线/面积"让位数字卡"的分工差别：那两者是空格分隔、天然不撞数字卡，
        #  甘特是冒号分隔、须靠次序）。置于 stats/bars/timeline 之前，仅拦"标题点名 + 清一色任务区间"的页，不含这些词或
        #  非区间的页原样走老逻辑、逐字节不变。
        _gantt_ct = sum(1 for p in points if isinstance(p, dict) and _gantt_split(p.get("text", "")))
        is_gantt = (2 <= n <= 8) and (_gantt_ct == n) and bool(re.search(
            r"甘特|排期|工期|项目计划|进度计划|实施计划|施工进度|时间表|工时安排|排产", pg_title or ""))
        # 瀑布图 / 桥图：一页 3~9 个"标签：[±]数值"（"营收：+5000""成本：-3200""净利：800"）→ **用形状画**成一排纵向
        #  浮动柱——不带号者＝落地柱（自 0 起）、带号者＝从上一运行合计接力的浮动柱（增鎏金/减铜橙/总额中性灰 + 柱间细
        #  连接线），一眼看清"从哪来、每项加减多少、到哪去"。给"利润桥/成本瀑布/资金增减/盈亏拆解"这类财务桥用，比一排
        #  数字更看清逐项加减的来龙去脉。**三闸门控**：①标题含瀑布/桥图/增减/盈亏/资金流类词 ②全段可拆成"标签:±值"
        #  （_waterfall_split）③既有带号的增减量、又有不带号的总额锚点（signed>=1 且 total>=1）——关键词与所有既有
        #  is_X **不相交**（瀑布/桥图/增减/盈亏/资金流/收支/净额/利润桥/成本桥）。与折线/面积"让位数字卡"的分工**不同**：
        #  瀑布行带冒号、增减行经 _parse_outline 会被 _stat_split 挂成数字卡（is_stats=True）——故**刻意不加 not is_stats**、
        #  靠在级联中**排在 is_stats 之前**取胜（同甘特那套次序取胜的道理）。置于 stats/bars 之前，仅拦"标题点名 + 清一色
        #  ±值 + 有增减也有总额"的页，不含这些词或形状不符的页原样走老逻辑、逐字节不变。
        _wf_parsed = [wf for wf in (_waterfall_split(p.get("text", "")) for p in points if isinstance(p, dict)) if wf]
        _wf_ct = len(_wf_parsed)
        _wf_signed = sum(1 for _l, _v, sg, _d in _wf_parsed if sg)
        _wf_total = _wf_ct - _wf_signed
        is_waterfall = (3 <= n <= 9) and (_wf_ct == n) and (_wf_signed >= 1) and (_wf_total >= 1) and bool(re.search(
            r"瀑布|桥图|增减|盈亏|资金流|收支|净额|利润桥|成本桥", pg_title or ""))
        # 子弹图 / 目标达成条：一页 2~6 个"指标：实际 / 目标"（"销售额：820 / 1000""满意度：92/95"）→ **用形状画**成每指标一条
        #  水平轨——实心测量条＝实际值（达标鎏金 / 未达标铜橙、可越过刻度线即超额）、竖刻度线＝目标值。给"目标对比/对标/达成
        #  对比/业绩对标"这类**清一色"实际对目标"**的看板用，比一排数字更看清"做到多少 vs 该做到多少（可超额）"。**双闸门控**：
        #  ①标题含目标对比/对标类词 ②全段可拆成"指标：实际/目标"（_bullet_split：冒号后斜杠分两个正数）——关键词与所有既有
        #  is_X **不相交**（目标对比/对标/达成对比/业绩对标…均非完成度环的"完成度/达成率"、非套餐对比的"方案/产品对比"）。
        #  与完成度环 gauge **刻意分工·两不相抢**：环认"标签：单个百分比"（_pct_split）、子弹认"指标：实际/目标两数"
        #  （_bullet_split·结构互斥），故同类"达成/目标"语义页按**行的形状**各归各。子弹行冒号后是"斜杠两数"、经
        #  _parse_outline 不会被 _stat_split 挂成数字卡（标签侧无数字→_stat_split 返回 None），故 is_stats 天然为假、
        #  **无需靠次序压 stats**；置于 stats/bars/双栏之前，仅拦"标题点名 + 清一色实际/目标"的页，不含这些词或形状不符
        #  的页原样走老逻辑、逐字节不变。
        _bullet_ct = sum(1 for p in points if isinstance(p, dict) and _bullet_split(p.get("text", "")))
        is_bullet = (2 <= n <= 6) and (_bullet_ct == n) and bool(re.search(
            r"目标对比|目标完成对比|目标值对比|实际对比|达成对比|对标|指标对标|业绩对标|实绩对比|实际与目标",
            pg_title or ""))
        # 哑铃图 / 连接点对比图（版式库扩充·纯新增·零回归）：一页 2~6 个"类别：前值 vs 后值"（"华东：820 vs 960"
        #  "客单价：120 → 156"）→ **用形状画**成每类别一条量程轴——前值铜橙点 + 后值鎏金点 + 两点间连线（连线长即差距），
        #  共用一条量程轴比跨类别位置。给"各区域 去年 vs 今年、各产品 计划 vs 实际、两期同比/环比对照"这类**两值对比**页用，
        #  比一排数字更看清"从多少到多少、差距多大"。**双闸门控**：①标题含同比/环比/两期/差距类词 ②全段可拆成"类别：前 vs 后"
        #  （_dumbbell_split：冒号后 vs/→/-> 连两个非负数）——关键词与所有既有 is_X **不相交**（同比/环比/两期/双期/差距/落差/
        #  缺口/峰谷 均非趋势的"趋势/走势"、非看板的"增长指标/KPI"、非双栏的"对比/并列"；"同比/环比"只在 _trend_re 的**点内**
        #  信号里出现、从不作页标题门控词，故绝不抢看板/折线）。与子弹图 bullet **刻意分工·两不相抢**：子弹认"指标：实际/目标"
        #  （斜杠两数·_bullet_split）、哑铃认"类别：前 vs 后"（vs 两数·_dumbbell_split），分隔符结构互斥。哑铃行 vs 两数经
        #  _parse_outline 不会被 _stat_split 挂成数字卡（实测"标签：数 vs 数"→ _stat_split 返回 None），故 is_stats 天然为假、
        #  **无需靠次序压 stats**；置于 stats/bars/双栏之前，仅拦"标题点名 + 清一色前 vs 后"的页，不含这些词或形状不符的页
        #  原样走老逻辑、逐字节不变。
        _dumbbell_ct = sum(1 for p in points if isinstance(p, dict) and _dumbbell_split(p.get("text", "")))
        is_dumbbell = (2 <= n <= 6) and (_dumbbell_ct == n) and bool(re.search(
            r"同比|环比|两期|双期|差距|落差|缺口|峰谷", pg_title or ""))
        # 复合版式：少量正文段落 + 一组数字卡 → 左正文 + 右数字卡同页（参照参考品牌 PPT"关于"页，省页又丰富）
        paras = [p for p in points if isinstance(p, dict) and not p.get("stat") and not p.get("bar")]
        is_composite = (
            1 <= len(paras) <= 3
            and 2 <= len(stat_items) <= 6
            and len(paras) + len(stat_items) == n
            and all(_disp_len(p["text"]) > 18 for p in paras)
        )
        # 卡片·要点扩充（用户 2026-07-10「卡片要点分类太少」）：四类新版式的**标题独特意图词门控**——
        #  刻意锚在**多字独特短语**（"编号要点/三大支柱/重中之重/六大特性"…）上，与所有既有 is_X 关键词不相交、
        #  绝不误抢普通要点页（零回归）；置于对比/双栏之前的 elif（labeled 少段页优先归卡片、不被 twocol 的 _all_labeled 吸走）。
        is_numbers = (2 <= n <= 8) and bool(re.search(
            r"编号要点|逐条编号|依次列举|条分缕析|分条列项|逐一列举|要点编号|编号清单", pg_title or ""))
        is_pillars = (2 <= n <= 4) and bool(re.search(r"支柱|四梁八柱", pg_title or ""))
        is_spotlight = (3 <= n <= 5) and bool(re.search(
            r"重中之重|主次分明|一主多次|主次聚焦|重点聚焦|主与次", pg_title or ""))
        is_iconrows = (2 <= n <= 6) and bool(re.search(
            r"特性一览|功能特性|产品特性|服务特色|核心特性|六大特性|五大特性|特色功能|特性亮点", pg_title or ""))
        # ── 叙述·收尾／流程·结构／对比·再扩充 版式的**内容自动命中**（用户 2026-07-11「新版式做 PPT 时也要和旧版式一样根据内容自动调用」）──
        #  上一批只把这些新版式接进了「显式点名 版式：X」与「在线编辑手动切」两条路；这里给**信号最清晰、且所有既有
        #  is_X 都未认领的独特标题词**补上**确定性内容触发**，让它们在做 PPT 时也能像老版式那样「按内容自动选中」。
        #  铁律：①每个关键词都与既有版式关键词**不相交**（只接管过去落到通用回落 grid/row/cards/focus 的那些页，
        #  纯改进、零回归）；②段数各按其 _fits 容量门控（装不下不触发）；③数据图表类（柱状/饼/仪表盘…）与卡片风格类
        #  （色带/边框/便签…）**刻意不加**内容触发——前者与既有 is_bars/is_share/is_gauge/is_radar/is_stats 抢同一数据形状、
        #  会回归既有数据版式选择；后者只是同一「罗列要点」的视觉变体、无独特内容信号——这两类仍走「显式点名 / 在线编辑切换」，
        #  另由 deck 级错开池择优轮换（下方 _VARIETY_POOL）。
        # 叙述·收尾（页面角色·独特词）：致谢 / 行动号召 / 联系方式 / 要点回顾 / 愿景展望 / 故事弧线 / 宣言主张 / 案例剖析 / 议程目录 / 人物名片
        is_gratitude = (2 <= n <= 4) and bool(re.search(
            r"致谢|感谢聆听|谢谢聆听|感谢观看|谢谢观看|感谢倾听|感谢您的聆听|感谢大家|感谢支持|感谢关注|感谢陪伴", pg_title or ""))
        is_cta = (2 <= n <= 4) and bool(re.search(
            r"行动号召|立即行动|马上行动|即刻行动|现在就开始|行动起来|一起行动|号召行动|坐言起行|现在就出发|马上开始", pg_title or ""))
        is_contact = (2 <= n <= 6) and bool(re.search(
            r"联系方式|联系我们|联络方式|联系电话|联系人|联络我们|如需联系|欢迎垂询|商务联系|联系信息|联络信息", pg_title or ""))
        is_recap = (2 <= n <= 6) and bool(re.search(
            r"要点回顾|内容回顾|本章回顾|本节回顾|回顾小结|核心回顾|重点回顾|全文回顾|课程回顾|要点重述|重点重述", pg_title or ""))
        is_vision = (2 <= n <= 4) and bool(re.search(
            r"愿景展望|未来愿景|发展愿景|共同愿景|愿景蓝图|美好愿景|战略愿景|远景展望", pg_title or ""))
        is_story = (3 <= n <= 6) and bool(re.search(
            r"起承转合|故事弧线|叙事弧线|故事脉络|叙事脉络|故事线|叙事线|情节推进|故事曲线", pg_title or ""))
        is_manifesto = (2 <= n <= 6) and bool(re.search(
            r"宣言|信条|誓言|我们的主张|理念宣言|价值宣言|品牌宣言|团队信条", pg_title or ""))
        is_casestudy = (3 <= n <= 4) and bool(re.search(
            r"案例剖析|案例分析|案例复盘|案例研究|标杆案例|典型案例|实战案例|成功案例|案例拆解|案例详解", pg_title or ""))
        is_agendarail = (3 <= n <= 8) and bool(re.search(
            r"议程|议题安排|今日议程|会议议程|分享大纲|内容提要|章节导览|本节安排", pg_title or "")
            or re.search(r"\bagenda\b", pg_title or "", re.I))
        is_profile = (2 <= n <= 6) and bool(re.search(
            r"人物名片|个人名片|嘉宾名片|个人简介卡|人物简介卡|个人档案|嘉宾档案", pg_title or ""))
        # 流程·结构（独特结构词）：鱼骨图 / 思维导图 / 关系网络 / 分支决策 / 分层架构（泳道 / 蛇形 / 流水线带「流程」意味，其 elif 置于时间线之前）
        is_fishbone = (2 <= n <= 6) and bool(re.search(
            r"鱼骨图|鱼骨分析|鱼骨|因果分析|因果图|根因分析|要因分析|石川图", pg_title or ""))
        is_mindmap = (2 <= n <= 6) and bool(re.search(
            r"思维导图|脑图|思维脑图|知识导图|心智图|思维图谱|知识图谱", pg_title or ""))
        is_network = (3 <= n <= 6) and bool(re.search(
            r"关系网络|关系图谱|关系网|网络图|相互关联|多方关系|协作网络|关联网络", pg_title or ""))
        is_branch = (2 <= n <= 4) and bool(re.search(
            r"决策树|分支决策|决策分支|条件分支|判定分支|分支流程|判定树|分叉决策", pg_title or ""))
        is_layers = (2 <= n <= 6) and bool(re.search(
            r"分层架构|技术分层|系统分层|架构分层|分层设计|层次架构|技术栈分层|逻辑分层", pg_title or ""))
        is_swimlane = (2 <= n <= 4) and bool(re.search(
            r"泳道|泳道图|跨部门流程|跨职能流程|角色分工流程|跨角色流程", pg_title or ""))
        is_snake = (3 <= n <= 8) and bool(re.search(
            r"蛇形流程|蛇形布局|蛇形排布|往复流程|回环流程|蛇形", pg_title or ""))
        is_pipeline = (3 <= n <= 6) and bool(re.search(
            r"流水线|流水作业|数据管道|处理管线|加工流水|数据流水线|作业流水", pg_title or ""))
        # 对比（两方对峙·独特词·置于双栏之前）：利弊清单 / 天平权衡 / 正面对决 / 针锋相对 / 一分为二——均恰好 2 段
        is_proscons = (n == 2) and bool(re.search(
            r"利弊|优缺点|得与失|利与弊|好处与坏处|正反两面|正与反|长短处|优劣势", pg_title or ""))
        is_scalebalance = (n == 2) and bool(re.search(
            r"天平|权衡取舍|利弊权衡|平衡取舍|权衡利弊|如何权衡|两难权衡|得失权衡", pg_title or ""))
        is_versus = (n == 2) and (bool(re.search(
            r"正面对决|两强对决|巅峰对决|终极对决|正面较量|正面交锋|狭路相逢|两雄相争", pg_title or ""))
            or bool(re.search(r"正面\s*pk|\bvs\.?\b对决", pg_title or "", re.I)))
        is_clash = (n == 2) and bool(re.search(
            r"针锋相对|激烈交锋|观点交锋|正面冲突|激辩|唇枪舌剑|短兵相接|激烈碰撞", pg_title or ""))
        is_splitpanel = (n == 2) and bool(re.search(
            r"一分为二|一体两面|双面性|两面性|两个侧面|两个维度|双视角|一体双面", pg_title or ""))
        # ── 主动选版式·**显式版式提示优先**（#331，用户"让大模型主动匹配主动使用这些版式"）──────────────
        #  上游若给了版式提示（_parse_outline 解析的「版式：X」指令，或调用方传入的 forced），且**该版式装得下本页
        #  内容形状**，就直接采用、跳过下面的标题关键词自动判定——这样大模型无需把魔法关键词塞进标题，也能主动点用
        #  任意版式（让这二十多种版式从"被动等关键词"变"主动被调用"）。**关键＝只认"形状装得下"的强制**：_fits 仅
        #  校验段数 / 结构信号（人名册、成对、问号、趋势…），**刻意不校验标题词**；形状不匹配（5 段硬塞维恩、无人名册
        #  硬塞团队卡…）则**忽略强制、回落自动判定**，绝不渲染崩坏版式（"好看又看得清"红线）。_fits 各项门槛与上方
        #  对应 is_X 的"非标题"部分逐条对齐、集中一处便于核对；认不出的提示词 _canon_forced 已归一成 None，不进此分支。
        forced_id = _canon_forced(forced)
        if forced_id:
            # ★2026-08-31 用户「编辑器里选版式很多不生效，选了都要实际生效」：
            #   ①可扩行类纯版式（超容量自然增行/延续·真机实测超容量要点全在）→ 恒采纳：
            #     concentric/hub/cycle/venn/twocol/timeline/grid/row/numbers/featurecards/accentcards/
            #     sidebar/ribboncards/notecards/duolist/framecards/statement/cta（终裁探针 18 项全绿）；
            #   ②固定槽位类（quadrant=4 槽/versus=2 槽/staircase≤5 阶…）与数据形状类（数字卡/条形图/甘特…）
            #     → 保持原闸：硬塞会**丢内容**（quadrant n=6 实测丢要点 5/6）或渲空框架/假数据——装不下回落
            #     自动判定，前端 layoutOverrideNote 如实告诉用户「这页装不下该版式」，绝不静默、绝不丢字。
            _fits = {
                # ── 可扩行类纯版式（终裁探针实测超容量不丢字 → 恒采纳）──
                "concentric": True, "hub": True, "cycle": True, "venn": True,
                "twocol": True, "timeline": True, "grid": True, "row": True,
                "numbers": True, "featurecards": True, "accentcards": True,
                "sidebar": True, "ribboncards": True, "notecards": True,
                "duolist": True, "framecards": True, "statement": True, "cta": True,
                "cards_right": True, "cards_left": True,
                # ── 数据形状信号类（保持严格：无对应数据＝空框架/假数据）──
                "team": (2 <= n <= 6) and _person_hits >= max(2, n - 1),
                "probsolve": (2 <= n <= 5) and _pair_ct == n,
                "trend": (2 <= n <= 5) and _pair_ct == n and _trend_sig >= 1,
                "faq": (2 <= n <= 5) and _q_ct >= max(1, (n + 1) // 2),
                "gauge": (2 <= n <= 5) and _gauge_ct == n,
                "radar": (3 <= n <= 8) and _radar_ct == n,
                "share": (2 <= n <= 8) and _share_ct == n,
                "curve": (3 <= n <= 12) and _curve_ct == n,
                "area": (3 <= n <= 12) and _curve_ct == n,
                "gantt": (2 <= n <= 8) and _gantt_ct == n,
                "waterfall": (3 <= n <= 9) and _wf_ct == n and _wf_signed >= 1 and _wf_total >= 1,
                "bullet": (2 <= n <= 6) and _bullet_ct == n,
                "dumbbell": (2 <= n <= 6) and _dumbbell_ct == n,
                "stats": is_stats, "bars": is_bars, "composite": is_composite,
                "columnchart": is_bars, "lollipop": is_bars, "rankbars": is_bars, "pictograph": is_bars,
                "donutchart": (2 <= n <= 8) and _share_ct == n,
                "progressbars": (2 <= n <= 7) and _gauge_ct == n,
                "thermometer": (2 <= n <= 6) and _gauge_ct == n,
                "scorecards": (2 <= n <= 8) and _radar_ct == n,
                "kpigrid": is_stats and n <= 9, "bignumber": is_stats and 2 <= n <= 4,
                "tradeoff": (2 <= n <= 4) and _pair_ct == n,
                # ── 固定槽位类（保持原闸：硬塞会丢内容——终裁探针实测 quadrant n=6 丢要点 5/6 等 48 项）──
                "funnel": 3 <= n <= 6, "pyramid": 3 <= n <= 6,
                "orgtree": 2 <= n <= 6, "chain": 3 <= n <= 6, "roadmap": 3 <= n <= 6,
                "hexagon": 3 <= n <= 6, "checklist": 3 <= n <= 7,
                "beforeafter": n == 2 or _beforeafter_split(points) is not None,
                "testimonial": 2 <= n <= 4,
                "awards": 2 <= n <= 5, "quadrant": n == 4, "staircase": 3 <= n <= 5,
                "compare": 2 <= n <= 4,
                "quote": (n == 1) and bool(_q0), "focus": n <= 1,
                "pillars": 2 <= n <= 4,
                "spotlight": 3 <= n <= 5, "iconrows": 2 <= n <= 6,
                "zigzag": 2 <= n <= 6,
                "iconband": 3 <= n <= 6,
                "versus": n == 2, "proscons": n == 2, "scalebalance": n == 2,
                "splitpanel": n == 2, "clash": n == 2,
                "comparetable": 2 <= n <= 6, "choicecards": 2 <= n <= 3,
                "tiercompare": 2 <= n <= 5, "spectrum": 2 <= n <= 6,
                "snake": 3 <= n <= 8, "swimlane": 2 <= n <= 4, "fishbone": 2 <= n <= 6,
                "pipeline": 3 <= n <= 6, "layers": 2 <= n <= 6, "gridmatrix": 4 <= n <= 9,
                "mindmap": 2 <= n <= 6, "network": 3 <= n <= 6, "phases": 2 <= n <= 4,
                "branch": 2 <= n <= 4,
                "contact": 2 <= n <= 6, "recap": 2 <= n <= 6,
                "vision": 2 <= n <= 4, "story": 3 <= n <= 6, "profile": 2 <= n <= 6,
                "manifesto": 2 <= n <= 6, "casestudy": 3 <= n <= 4,
                "agendarail": 3 <= n <= 8, "gratitude": 2 <= n <= 4,
            }
            if _fits.get(forced_id):
                fl = forced_id
                # 强制时间线 + 步少且短 → 横向阶梯（与自动判定同口径，但不依赖标题门控的 is_timeline_h）
                if fl == "timeline" and n <= 4 and all(
                        _disp_len(p.get("text", "")) <= 18 for p in points if isinstance(p, dict)):
                    fl = "timeline_h"
                return fl, stat_items, bar_items, paras, _q0
        if is_funnel:
            layout = "funnel"                         # 漏斗：转化逐级收敛（销售/获客）——标题词＝最强意图，先于内容形状判定
        elif is_pyramid:
            layout = "pyramid"                        # 金字塔：层级逐级扩展（层次/分层）
        elif is_concentric:
            layout = "concentric"                     # 同心圆 / 圈层：核心圈 + 层层向外包裹的圆环带（由内而外）——比中心辐射更具体，"圈层"意图优先（"生态圈层"含"生态圈"不可误判为辐射）
        elif is_hub:
            layout = "hub"                            # 中心辐射：核心+周边拓扑——标题词＝最强意图，先于内容形状判定
        elif is_cycle:
            layout = "cycle"                          # 循环 / 闭环：环形节点 + 带箭头连线首尾相接（周而复始）
        elif is_venn:
            layout = "venn"                           # 维恩 / 交集：2~3 个半透明圆交叠（交叠处＝交集 / 共同点）
        elif is_orgtree:
            layout = "orgtree"                        # 组织架构 / 树形层级：根节点 + 肘形连线分叉到子节点（自上而下分级）
        elif is_chain:
            layout = "chain"                          # 流程箭头链 / 价值链：首尾相扣的横向箭头链（环节逐级传递·上下游）——标题词＝最强意图，先于时间线/双栏/宫格
        elif is_roadmap:
            layout = "roadmap"                        # 里程碑路线图 / 横向时间轴：横轴 + 菱形节点 + 上下交替"年份+事件"卡（编年体大事记）——标题词＝最强意图，先于竖向步骤时间线
        elif is_team:
            layout = "team"                           # 团队介绍 / 人物卡：一排"圆头像章 + 姓名 + 头衔 + 简介"——标题词＋人名册双层门控，先于宫格/双栏/数字卡
        elif is_hex:
            layout = "hexagon"                        # 六边形蜂巢 / 模块集群：互锁的平顶六边形带（鎏金/铜橙交替 + 居中标签）——标题词门控，先于宫格/双栏/数字卡
        elif is_checklist:
            layout = "checklist"                      # 检查清单 / 实施清单：逐行勾选清单（鎏金勾选框 + ✓ + 条目）——标题词门控，先于宫格/双栏/数字卡
        elif is_beforeafter:
            layout = "beforeafter"                    # 前后对比：左右双面板 + 中间右向箭头（左沉静→右高亮，示转变提升）——标题词门控 + 两段或按前/后标签分组(多对多·#337)，先于通用双栏
        elif is_probsolve:
            layout = "probsolve"                       # 痛点→对策：逐行"痛点卡 →(凹口箭头) 对策卡"映射表（八角警示+鎏金对策）——标题词门控 + 全段成对，先于通用双栏
        elif is_testimonial:
            layout = "testimonial"                     # 客户评价 / 证言墙：并排评价卡（大号鎏金引号 + 原话 + 署名）——标题词门控，先于宫格/双栏/数字卡
        elif is_trend:
            layout = "trend"                           # KPI 增长指标 / 业绩看板：一排"指标卡"（指标名 + 大数值 + 升/降箭头趋势条）——标题词门控 + 全段成对 + 含趋势信号，先于数字卡
        elif is_faq:
            layout = "faq"                             # 常见问答 / FAQ：纵向问答卡（「问」铭牌 + 问题加粗 + 铜橙强调条 + 解答）——标题词门控 + 过半带问号，先于宫格/双栏
        elif is_awards:
            layout = "awards"                          # 荣誉资质 / 获奖认证墙：并排"奖章卡"（鎏金圆盘 + 五角星徽 + 奖项名 + 颁发方/年份）——标题词门控，先于宫格/双栏/数字卡
        elif is_gauge:
            layout = "gauge"                           # 完成度 / 达成率 环形仪表盘：并排"环形进度表盘"（浅底环 + 鎏金进度弧 + 圆心百分比 + 标签）——标题词门控 + 全段百分比，先于数字卡/条形图/复合
        elif is_radar:
            layout = "radar"                           # 综合能力 / 胜任力 雷达图：原生蛛网/雷达图（多维分值一眼看长短板）——标题词门控 + 全段分值，先于数字卡/条形图/复合
        elif is_share:
            layout = "share"                           # 市场份额 / 收入构成 饼图：原生饼图（各部分占整体一眼看清）——标题词门控 + 全段数值，先于数字卡/条形图/复合（gauge 在前，"完成占比"仍归仪表盘）
        elif is_curve:
            layout = "curve"                           # 月度/季度 趋势折线图：原生折线图（某指标随时间怎么走一眼看清）——标题词门控 + 全段时段数值，先于数字卡/条形图/复合（KPI 看板在前，成对涨跌卡仍归看板）
        elif is_area:
            layout = "area"                            # 累计/规模 面积图：原生面积图（某体量随时间攒到多大一眼看清）——与折线同形不同意·标题词门控 + 全段时段数值 + 未成数字卡，先于数字卡/条形图/复合（折线在前，含趋势词的页仍归折线）
        elif is_gantt:
            layout = "gantt"                           # 甘特图 / 项目排期：横向工期条按起止落在共享时间轴（起点错开·条长即工期·并行上下对齐）——标题词门控 + 全段成"任务:起-止"区间，**先于数字卡**（甘特行带冒号故须靠次序压过 is_stats）
        elif is_waterfall:
            layout = "waterfall"                       # 瀑布图 / 桥图：纵向浮动柱按运行合计接力（增鎏金·减铜橙·总额中性灰·柱间连接线）——标题词门控 + 全段成"标签:±值" + 有增减也有总额，**先于数字卡**（增减行带冒号故须靠次序压过 is_stats）
        elif is_bullet:
            layout = "bullet"                          # 子弹图 / 目标达成条：每指标一条水平轨（测量条＝实际·达标鎏金/未达标铜橙·可越刻度线即超额，竖刻度线＝目标）——标题词门控 + 全段成"指标:实际/目标"，先于数字卡/条形/双栏（子弹行冒号后是斜杠两数·不被 _stat_split 挂卡故 is_stats 天然为假，与完成度环按行的形状各归各）
        elif is_dumbbell:
            layout = "dumbbell"                        # 哑铃图 / 连接点对比：每类别一条量程轴（前值铜橙点·后值鎏金点·两点连线示差距·共享量程比跨类别位置）——标题词门控 + 全段成"类别:前 vs 后"，先于数字卡/条形/双栏（哑铃行 vs 两数不被 _stat_split 挂卡故 is_stats 天然为假，与子弹图按行的分隔符各归各）
        elif is_composite:
            layout = "composite"                      # 左正文 + 右数字卡
        elif is_stats:
            layout = "stats"                          # 多数"数值｜说明" → 数字卡片页（参照品牌 PPT 的关键数据）
        elif is_bars:
            layout = "bars"                           # "标签=数值" → 对比条形图（参照品牌 PPT 的液体式 vs 气体式）
        elif is_swimlane:
            layout = "swimlane"                       # 泳道流程：每条一条横向泳道（角色分工）——「泳道」词明确、先于通用时间线
        elif is_snake:
            layout = "snake"                          # 蛇形流程：步骤卡蛇形折返省空间——「蛇形」词明确、先于通用时间线
        elif is_pipeline:
            layout = "pipeline"                       # 流水线：横贯管道 + 阀门节点（连续贯通）——「流水线」词明确、先于通用时间线
        elif is_branch:
            layout = "branch"                         # 分支决策：菱形决策节点 + 箭头分叉牵出结果卡——「分支决策/决策树」词明确、先于通用时间线（免被"路径"等词误归时间线）
        elif is_timeline:
            layout = "timeline_h" if is_timeline_h else "timeline"  # 流程/步骤 → 横向阶梯(步少且短)或竖向时间线；**先于双栏**，保证"第一步：…"走时间线而非并排
        elif is_quadrant:
            layout = "quadrant"                       # 4 项"矩阵/象限/SWOT" → 2×2 矩阵 + 中央鎏金十字轴
        elif is_staircase:
            layout = "staircase"                      # 3~5 项"进阶/升级/登高" → 上升楼梯
        elif is_numbers:
            layout = "numbers"                        # 2~8 项"编号要点/逐条编号/依次列举" → 大号鎏金序号编号卡阵（标题词门控，先于对比/双栏）
        elif is_pillars:
            layout = "pillars"                        # 2~4 项"几大支柱/四梁八柱" → 带鎏金顶帽的并列立柱（标题词门控，先于对比/双栏）
        elif is_spotlight:
            layout = "spotlight"                      # 3~5 项"重中之重/一主多次/主次分明" → 左主角大卡 + 右配角小卡（标题词门控，先于对比/双栏）
        elif is_iconrows:
            layout = "iconrows"                       # 2~6 项"功能特性/N 大特性/产品特色" → 整行方形图标 + 标题 + 说明的特性清单（标题词门控，先于对比/双栏）
        # —— 对比·再扩充（两方对峙独特词）：置于 is_compare / is_twocol 之前，"利弊/天平/正面对决/针锋相对/一分为二"走专属两方版式 ——
        elif is_proscons:
            layout = "proscons"                       # 利弊清单：左优势 ✓ / 右不足 ✗ 双栏（"利弊/优缺点/得与失"·恰好 2 段）
        elif is_scalebalance:
            layout = "scalebalance"                   # 天平权衡：横梁 + 支点 + 左右吊盘（"天平/权衡取舍"·恰好 2 段）
        elif is_versus:
            layout = "versus"                         # 正面对决：左右两阵营 + 中央 VS 圆牌（"正面对决/两强对决"·恰好 2 段）
        elif is_clash:
            layout = "clash"                          # 针锋相对：上下面板箭头对冲 + 中央焦点（"针锋相对/交锋/激辩"·恰好 2 段）
        elif is_splitpanel:
            layout = "splitpanel"                     # 一分为二：整卡中央竖线劈开左右对照（"一分为二/一体两面"·恰好 2 段）
        # —— 流程·结构·再扩充（独特结构词）：鱼骨 / 思维导图 / 关系网络 / 分支决策 / 分层架构 ——
        elif is_fishbone:
            layout = "fishbone"                       # 鱼骨图：主脊 + 结果箭头 + 上下交替鱼刺挂主因卡（因果归纳）
        elif is_mindmap:
            layout = "mindmap"                        # 思维导图：中央核心 + 左右对称分支牵回中心（中心发散）
        elif is_network:
            layout = "network"                        # 关系网络：节点沿椭圆均布 + 两两连边（多对多网状）
        elif is_layers:
            layout = "layers"                         # 分层架构：自上而下通栏色带 + 左端色标（叠层堆叠）
        # —— 叙述·收尾·再扩充（页面角色独特词）：致谢 / 行动号召 / 联系方式 / 要点回顾 / 愿景展望 / 故事弧线 / 宣言 / 案例 / 议程 / 人物名片 ——
        elif is_gratitude:
            layout = "gratitude"                      # 致谢收束：超大致谢词 + 鎏金分隔线 + 寄语落款（收尾致谢）
        elif is_cta:
            layout = "cta"                            # 行动号召：居中大号主张 + 支撑短句 + 鎏金按钮胶囊（促动收尾）
        elif is_contact:
            layout = "contact"                        # 联系方式：逐行渠道首字圆标 + 渠道名 + 内容（联系信息条）
        elif is_recap:
            layout = "recap"                          # 要点回顾：逐条左金线 + 鎏金序号圆 + 结论（收束小结）
        elif is_vision:
            layout = "vision"                         # 愿景展望：上下金线夹居中大号愿景 + 并列支柱短卡（置于 is_quote 之前，2~4 段愿景走此、单句愿景仍归引用）
        elif is_story:
            layout = "story"                          # 故事弧线：起承转合逐拍升高卡 + 卡间箭头顺连（情节递进）
        elif is_manifesto:
            layout = "manifesto"                      # 宣言主张：左侧通栏金条 + 右侧超大序号信条声明（平铺有力）
        elif is_casestudy:
            layout = "casestudy"                      # 案例剖析：挑战→方案→成效并列剖面，末栏成效鎏金高亮（3~4 段）
        elif is_agendarail:
            layout = "agendarail"                     # 议程目录：左侧议程索引栏 + 右侧逐条带序号章节（分节导航）
        elif is_profile:
            layout = "profile"                        # 人物名片：左侧大圆头像章 + 右侧姓名/头衔/简介（聚焦单人）
        elif is_compare:
            layout = "compare"                        # 2~4 项"套餐/定价/方案对比/选型" → 并排方案列（价目表式）——先于双栏，"方案对比"走对照列而非并列正文
        elif is_twocol:
            layout = "twocol"                         # 对比/两种/二者 或 并列(技术/产品/服务) → 并排双栏/三栏
        elif is_quote:
            layout = "quote"                          # 单句"观点/金句/结语/寄语" → 引用聚焦页
        elif n <= 1 and not continuation:
            layout = "focus"                          # 单点 → 聚焦大卡（仅**真正的单点节**；拆页延续页落单的那条落到下方竖卡、不放大，#626）
        elif n in (4, 5, 6, 7, 8, 9) and short:
            layout = "grid"                           # 4/6 条短要点 → 2×N 语义图标宫格
        elif n == 3 and short:
            layout = "row"                            # 3 条短要点 → 横排图标卡
        elif layout not in ("cards_left", "cards_right"):
            layout = "cards_right"                    # 其余（长内容/不规则）→ 竖卡
        return layout, stat_items, bar_items, paras, _q0


# ── 版式雷同自动错开（deck 级·纯函数·用户 2026-07-10「继续优化制作PPT功能和PPT·在线编辑功能」）──────────
#  一份 PPT 里，多张「没有专属结构、走通用回落」的内容页（3~5 条短要点那种）逐页各自判版式时会**全撞成同一种**
#  （清一色横排卡 row / 宫格 / 竖卡），连着翻像复读机、不像专业路演稿。这里在**渲染前**做一遍 deck 级「错开」：
#  只对**通用回落页**——相邻两页若版式雷同，就把后一页换成「装得下同款内容」的另一种**中性**版式：既有经典中性
#  版式（宫格 grid / 横排 row / 图标行 iconrows / 编号卡 numbers / 竖卡 cards_right），也交织进一批**同样中性**的卡片
#  皮肤（色带卡 accentcards / 便签卡 notecards / 描边卡 framecards / 侧栏清单 sidebar / 双列清单 duolist）——它们都只是
#  「把要点换个卖相摆出来」、不挑「标题＋说明」结构（纯要点也装得漂亮）、不强加漏斗/循环/团队那类语义，让整套 PPT
#  自动用上更多好看的卡片版式、连着翻不再千篇一律。绶带卡/主张卡/锯齿卡等**挑内容结构**的皮肤刻意不入池（纯要点里
#  会空半张卡或错抬主次），只留给「版式：X」显式点选。它是 _decide_layout（唯一真源·逐页纯判定）之上的一层**很薄的
#  deck 级视图**，**绝不改** _decide_layout 的单页判定（逐页单元测试分毫不动）；换上去的每种都仍过 _decide_layout 的
#  _fits 闸（装不下就不换）；渲染循环与 annotate_pages_layout **共用本函数**→面板显示＝真实渲染。
_VARIETY_POOL = ("grid", "accentcards", "row", "notecards", "iconrows",
                 "framecards", "numbers", "sidebar", "cards_right", "duolist")  # 中性版式池（经典×卡片交织·轮换目标·顺序＝视觉偏好）
_VARIETY_SOURCES = frozenset({"grid", "row", "cards_right"})            # 可被错开的「通用自然版式」(归一后)；focus 单点大卡不动
_VARIETY_RECENT_WINDOW = 3   # 除了「绝不与紧邻上页雷同」，还尽量避开最近这么多页真渲版式——连着翻不再隔一页又冒同款


def _diversify_generic_layouts(pages):
    """为每页算一个「错开版式」forced 覆盖：返回与 pages 等长的 list——**通用回落页**给标准版式 id、其余给 None。
    调用方按 `forced = pg.get('layout_hint') or overrides[i]` 取用（通用页 hint 恒空→取覆盖；显式/专属页覆盖恒 None）。

    铁律：
      ① 只碰通用页：**显式点了版式**(layout_hint 非空) 的、或**按内容判出专属版式**(数字卡/团队/时间线/漏斗/各类
         数据图… 即自然版式不在 _VARIETY_SOURCES 里) 的页，覆盖恒 None、原样不动（绝不把有含义的结构图换成中性卡）。
      ② 换上去的版式必须过 _decide_layout 的 _fits 闸——用 forced=cand 回喂唯一真源，被采纳(原样吐回)才算「装得下」；
         装不下就不换（复用唯一真源判形状，**绝不另写一套 _fits**·§改一处先摸全链·同一逻辑只留一处）。
      ③ 硬规矩：**相邻两页绝不雷同**（跟紧邻上页真渲版式撞了必换）。软目标：还尽量避开**最近 _VARIETY_RECENT_WINDOW
         页**真渲版式，别「隔一页又冒同款」——长 PPT 连着翻更有层次。换也只在中性池里按游标轮，确定性。
         优先挑「既不同于紧邻上页、也不在最近窗口里」的；窗口躲不开又非换不可（相邻真撞）才退而求其次只保证相邻不同；
         都找不到装得下的替补，就接受这一处重复（绝不硬塞畸形版式）。「能不动就不动」——不在窗口里的自然版式保持原样。
      ④ 纯函数：只读 pages 的 title/bullets/layout_hint/section_first，不改入参、无共享可变态（§5g）。"""
    pages = pages or []
    n = len(pages)
    overrides = [None] * n
    if n < 2:
        return overrides  # 单页 deck 无所谓「雷同」，直接原样

    def _canon(lid):
        return _LAYOUT_CANON_DISPLAY.get(lid, lid)   # timeline_h→timeline、cards_left→cards_right，便于比对/去重

    def _auto_layout(pg, forced):
        # 复用唯一真源 _decide_layout 判本页版式（forced 给 None ＝自然版式；给 cand ＝试「装得下吗」）。
        # 内容再离谱也不让错开崩：兜底成「竖卡」——一个恒装得下的中性版式（§5d 绝不因异常丢页/乱版）。
        try:
            cont = not bool(pg.get("section_first"))
            return _canon(_decide_layout(pg.get("title") or "", pg.get("bullets") or [],
                                         forced=forced, continuation=cont)[0])
        except Exception:  # noqa: BLE001
            return "cards_right"

    recent = []       # 最近若干页「真正会渲」的版式（归一后·最新在末尾）——专属页也进，它天然把雷同链断开
    cursor = 0

    def _pick(pg, prev_eff, avoid, skip_recent):
        # 在中性池里按游标找一个「装得下、且≠紧邻上页」的替补；skip_recent=True 时再顺带避开最近窗口 avoid。
        # 找到返回 (版式, 新游标)，找不到返回 (None, 原游标)。复用唯一真源判「装得下」，绝不另写 _fits。
        for step in range(len(_VARIETY_POOL)):
            cand = _VARIETY_POOL[(cursor + step) % len(_VARIETY_POOL)]
            if cand == prev_eff:
                continue
            if skip_recent and cand in avoid:
                continue
            if _auto_layout(pg, cand) == cand:
                return cand, (cursor + step + 1) % len(_VARIETY_POOL)
        return None, cursor

    for i, pg in enumerate(pages):
        if not isinstance(pg, dict):
            recent = []       # 非 dict 页（容错）：不参与错开、并断开相邻链 + 清空最近窗口
            continue
        nat = _auto_layout(pg, pg.get("layout_hint"))
        hint = pg.get("layout_hint")
        eligible = (hint is None or (isinstance(hint, str) and not hint.strip())) and (nat in _VARIETY_SOURCES)
        if not eligible:
            recent.append(nat)   # 显式/专属页原样，但计入「真渲版式」窗口（它把相邻/近邻雷同都断开）
            continue
        prev_eff = recent[-1] if recent else None
        window = set(recent[-_VARIETY_RECENT_WINDOW:])     # 最近窗口（含紧邻上页）
        hard_collision = prev_eff is not None and nat == prev_eff     # 与紧邻上页真撞（必须换）
        soft_repeat = nat in window                                   # 隔页重复（尽量换）
        eff = nat             # 默认：不在窗口里就保持自然版式（能不动就不动）
        if hard_collision or soft_repeat:
            cand, ncur = _pick(pg, prev_eff, window, skip_recent=True)   # 先挑「窗口外」的
            if cand is None and hard_collision:
                cand, ncur = _pick(pg, prev_eff, window, skip_recent=False)  # 窗口躲不开又非换不可→只保相邻不同
            if cand is not None:
                eff, cursor = cand, ncur
            # 否则保持 nat：soft_repeat 找不到更好的就接受隔页重复；hard_collision 连替补都没有才极端兜底（绝不硬塞畸形）
        overrides[i] = None if eff == nat else eff
        recent.append(eff)
    return overrides


def _parse_outline(title: str, md: str) -> dict:
    """把 Markdown 成品解析成大纲：封面(标题+副标题) + 若干内容页(页标题 + 要点)。
    每个「## / #」起一页；其下的 - / * / 段落 / ### 作要点。要点过多按密度上限拆页。"""
    # 先抽出图表 → 原生可编辑图表（F1-1）：```chart 围栏块原位留占位行 @@OWLAGENT_CHART_k@@（先于代码围栏处理，免被当代码块吞掉）。
    # 更先抽出配图（T128）：独立成行的 `![说明](位置)` → 占位行 @@OWLAGENT_IMAGE_k@@（与表格/图表同一套占位机制）。
    # 只抽**出稿入口已经取到图**的那些；没预解析过（直接调 _parse_outline 的老路径）一张不抽，行为逐字不变。
    md, _images = docimages.extract_images(md or "")
    md, _charts = _extract_charts(md or "")
    # 再抽出表格 → 原生可编辑表格（F1-1）：原位留占位行 @@OWLAGENT_TABLE_k@@（无竖线，不被后续误判）；
    # 抽不走的畸形表再由 _flatten_md_tables 兜底拍平成要点（优雅降级、绝不丢数据）。
    md, _tables = _extract_tables(md)
    md = _flatten_md_tables(md)
    lines = md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    cover_sub = ""
    pages: list[dict] = []  # {title, bullets:[(text, level)]}
    cur: dict | None = None
    seen_heading = False
    in_code = False
    # 防丢内容：``` 代码围栏必须成对才「吞」其间内容；落单 / 奇数个（未闭合或杂散的 ```）一律不进代码态——
    # 否则一个杂散 ``` 会把它之后的所有要点 / 页面整段跳过、静默丢光（与 docx / pdf 同源的数据丢失，§5d 绝不丢产出）。
    _honor_fences = (sum(1 for _ln in lines if _ln.strip().startswith("```")) % 2 == 0)

    def new_page(t: str) -> None:
        # 页标题**统一剥掉开头的自动序号**（用户 2026-07-10：标题里不要出现「01/02/66 02/6.6…」这类编号——
        #   会重号、且删一页得改一串号）。与目录页共用 _strip_section_num、连剥多重；剥净成空则回落「内容」。
        nonlocal cur
        cur = {"title": _strip_section_num(t.strip()) or "内容", "bullets": []}
        pages.append(cur)

    for raw in lines:
        s = raw.strip()
        if s.startswith("```"):
            if _honor_fences:
                in_code = not in_code
            continue
        if in_code or not s:
            continue
        if len(s) >= 3 and len(set(s)) == 1 and s[0] in "-*_":
            continue  # 水平分隔线 --- / *** / ___：PPT 各 ## 已自然分页、无需再渲线；丢掉记号不残留字面（与 docx/pdf 一致不漏记号）
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            lvl, text = len(m.group(1)), m.group(2).strip()
            if lvl <= 2:
                new_page(text)
                seen_heading = True
            else:  # ### 及更深 → 作为当前页的小标题要点（加粗）
                if cur is None:
                    new_page(text)
                else:
                    cur["bullets"].append({"text": text, "level": 0, "strong": True, "_src": len(cur["bullets"])})
            continue
        # 显式版式指令（#331，用户"让大模型主动匹配主动使用版式"）：「版式：X」/「布局：X」/「layout: X」
        #  （可被 <!-- --> 注释包裹、可带列表记号）→ 给**当前页**挂版式提示 layout_hint，供 _decide_layout 主动选版式。
        #  ① X 能归一成已知版式 id → 消费并挂 layout_hint；
        #  ② 归一不出、但形如"版式名尝试"（短·单词·无句读，如 图表/表格/风车图/陀螺图/暂不支持或拼错的虚构版式名）
        #     → **消费丢弃、回落自动版式**：绝不把"版式：图表"整行漏成一张正文卡片（#341 真渲抓到——那张漏卡还会
        #     顶掉本页 is_bars/is_stats 的"整页同型"判定，把一页数字打成宫格）；
        #  ③ 归一不出、且形如**成句正文**（如"版式：选对版式很重要"）→ **不消费、落下去当普通正文**，绝不吞内容
        #     （§5d 绝不丢数据）。须在普通要点匹配之前判，免被当成要点收走。
        md_dir = re.match(r"^(?:[-*+]\s*)?(?:<!--\s*)?(?:版式|版面|布局|版型|layout)\s*[:：=]\s*(.+?)\s*(?:-->)?$", s, re.I)
        if md_dir is not None and cur is not None:
            _dv = md_dir.group(1)
            _hint = _canon_forced(_dv)
            if _hint:
                cur["layout_hint"] = _hint
                continue
            if _looks_like_layout_word(_dv):  # 不识别但显是版式名 → 丢指令、回落自动版式（不漏成卡片）
                continue
        # 底部收口金句 / 小结（#333，参照会销参考 PPT：内容页底部一行 takeaway 收口）：「小结：X」/「金句：X」/
        #  「一句话：X」/「takeaway: X」→ 给**当前页**挂 takeaway，渲成底部居中收口行（不当要点卡、不占版心；缺则不渲、零回归）。
        #  与「版式：X」同款机制：须在普通要点匹配之前判，免被当成要点收走；X 为空则不消费、落下去当普通正文（§5d 绝不丢数据）。
        md_take = re.match(r"^(?:[-*+]\s*)?(?:<!--\s*)?(?:小结|金句|一句话|收口|要义|takeaway|key\s*takeaway)\s*[:：=]\s*(.+?)\s*(?:-->)?$", s, re.I)
        if md_take is not None and cur is not None:
            _tk = md_take.group(1).strip()
            if _tk:
                cur["takeaway"] = _tk
                continue
        m = re.match(r"^(?:[-*+]|\d+[.)])\s+(.*)$", s)
        if m:
            indent = len(raw) - len(raw.lstrip())
            if cur is None:
                new_page("要点")
            icon, btext = _extract_icon(m.group(1).strip())
            b = {"text": btext, "level": 1 if indent >= 2 else 0}
            if icon:
                b["icon"] = icon  # 模型为该要点指定的图标（强关联）
            st = _stat_split(btext)
            if st:
                b["stat"] = st   # "数值｜说明" → 数字卡
            else:
                br = _bar_split(btext)
                if br:
                    b["bar"] = br  # "标签=数值" → 对比条形图
                else:
                    # "数值｜很长的说明"没当成数字卡(说明过长)→ 退化成普通段落时，把开头的竖线分隔符换成干净间隔，
                    #  别让"｜"原样出现在正文里（如 "70%｜已启动…" → "70%  已启动…"）。
                    _bt = re.sub(r"^(\s*\S{1,12}?)\s*[｜丨]\s*", r"\1  ", btext)
                    #  竖线就落在最开头（前面没有数值，如"｜只有说明…"）：上面那条要求竖线前有字符、匹配不到，
                    #  这里把开头的孤立竖线直接去掉，别让它孤零零漏在正文最前面（鲁棒性压测真渲抓到）。
                    b["text"] = re.sub(r"^\s*[｜丨]\s*", "", _bt)
            b["_src"] = len(cur["bullets"])  # 本页解析序（0基）：供页内直接编辑把正文卡认回**源大纲第几条要点**、改回同一条
            cur["bullets"].append(b)
            continue
        # 原生表格占位行（_extract_tables 抽出的表）：本页挂一张原生表，render_table 渲成可编辑表格。
        mt = re.fullmatch(r"@@OWLAGENT_TABLE_(\d+)@@", s)
        if mt:
            if cur is None:
                new_page("数据表")
            ti = int(mt.group(1))
            if 0 <= ti < len(_tables):
                cur.setdefault("tables", []).append(_tables[ti])
            continue
        # 原生图表占位行（_extract_charts 抽出的 ```chart 块）：本页挂一张原生图表，render_chart 渲成可编辑图表。
        mc = re.fullmatch(r"@@OWLAGENT_CHART_(\d+)@@", s)
        if mc:
            if cur is None:
                new_page("数据图表")
            ci = int(mc.group(1))
            if 0 <= ci < len(_charts):
                cur.setdefault("charts", []).append(_charts[ci])
            continue
        # 配图占位行（T128·docimages.extract_images 抽出的独立图片行）：本页挂一张配图，渲染时整幅放进版心。
        mi = re.fullmatch(r"@@OWLAGENT_IMAGE_(\d+)@@", s)
        if mi:
            if cur is None:
                new_page("配图")
            ii = int(mi.group(1))
            if 0 <= ii < len(_images):
                # 只放 {"ref","alt"} 这种**纯 JSON 可序列化**的东西，绝不放图片字节——
                # pages 会被 annotate_pages_layout 序列化发给前端在线编辑面板，混进 bytes 当场炸。
                cur.setdefault("images", []).append(_images[ii])
            continue
        # 引用块 > …：PPT 无独立引用版式，去掉 > 记号后当普通段落/要点（与 docx 渲成 callout、pdf 渲成引用块同口径，至少不漏 > 记号）。
        if s.startswith(">"):
            s = s.lstrip(">").strip()
            if not s:
                continue
        # 普通段落：封面前的第一句当副标题；否则作要点
        if not seen_heading and not cover_sub:
            sub = _strip_cover_label(s)
            if sub:  # 纯标签行（如只写了「副标题：」没正文）不占副标题位、留给下一句
                cover_sub = sub
            continue
        if cur is None:
            new_page("概述")
        icon, btext = _extract_icon(s)
        b = {"text": btext, "level": 0}
        if icon:
            b["icon"] = icon
        b["_src"] = len(cur["bullets"])  # 本页解析序（0基）：与上方列表要点同口径，供页内直接编辑认回源大纲第几条
        cur["bullets"].append(b)

    # 滤掉模型误写成「章节」的结构页（封面/目录/结尾等由系统自动生成，不该再占内容页、也不该进目录）——
    # 否则目录里冒出"封面/目录/结束页"这种冗余项、还白白多出几页（用户 2026-06-11）。
    _BOGUS = ("封面", "封底", "目录", "结尾", "结尾页", "结束", "结束页", "谢谢", "谢谢观看",
              "感谢", "感谢观看", "致谢", "扉页", "尾页", "结语页")
    pages = [pg for pg in pages if pg.get("title", "").strip() not in _BOGUS] or pages
    # 副标题兜底（§5d 绝不丢字）：用户/模型很常把封面副标题写成"紧跟标题的一个 ## 短章节"（有标题、没要点）——
    # 这种本会被下面"丢空章节"直接删掉、副标题文字凭空消失（实测 plain-text 副标题正常、写成 ## 则全丢）。故：
    # 封面还没有副标题、且**首个**章节恰是"空壳短标题"（≤36 显示字、又不是"第N章/部分/篇"这类结构分隔词）时，
    # 把它提升为封面副标题（而非默默丢弃）；空壳页本身仍交给下一行的空章节过滤删除，常规含内容的首节零影响。
    if not cover_sub and pages:
        _p0 = pages[0]
        _t0 = (_p0.get("title") or "").strip()
        _is_divider = bool(re.match(r"第\s*[0-9一二三四五六七八九十百零]+\s*(?:章|节|部分|篇|讲|回)|[上中下]篇|part\b|chapter\b", _t0, re.I))
        if _t0 and not _is_divider and _disp_len(_t0) <= 36 \
                and not (_p0.get("bullets") or _p0.get("tables") or _p0.get("charts") or _p0.get("images")):
            cover_sub = _t0
    # 丢掉"空章节"（有标题、零要点）——否则会渲染成一整页"（无要点）"占位，纯浪费、还显得没做完
    # （用户"控页数、不偷工减料"：不偷工减料 ≠ 堆空页；空页既没内容又拉低密度，删掉更精炼）。
    pages = [pg for pg in pages if pg.get("bullets") or pg.get("tables") or pg.get("charts") or pg.get("images")] or pages

    # 密度/防溢出：长内容竖卡页按**半宽卡片**总高控制在一页版心内、超出拆成延续页（同标题多页、不加「（续）」；卡片高度随文字自适应、绝不溢出，§3.2）。
    # ⚠️ **但短要点页要先放过拆分**：它们将走"宫格(2-up)/横排(3-up)/聚焦"紧凑版式、整页本就放得下；
    #    若按竖卡高度去拆，6 个短关键词会被误拆成 5+1——既丢了 2×3 宫格、碎片页 n∉{4,6} 又退化成竖卡
    #    （用户"六大应用场景没出宫格"的真因）。故：短要点的 1/3/4/6 条整节**不拆**，与版式选择口径一致。
    split_pages: list[dict] = []
    for sidx, pg in enumerate(pages, start=1):
        _n0 = len(split_pages)  # 本页 emit 起点：用于把底部收口金句只挂到本页**最后一张**（拆页时收口落在结论页，#333）
        page_tables = pg.get("tables") or []
        page_charts = pg.get("charts") or []
        page_images = pg.get("images") or []   # T128：本页的配图（各自成页）
        raw_bs = _fold_subbullets(pg["bullets"])
        # 只有原生表格/图表、没有要点的页 → 不塞"（无要点）"占位，直接出表格/图表页；有要点才按密度拆要点页。
        bs = raw_bs or ([] if (page_tables or page_charts or page_images) else [{"text": "（无要点）", "level": 0}])
        _first = [True]  # 闭包可变标志：本章**第一张** emit 出的页（要点页/表格页/图表页）才是 section_first

        def _emit(chunk, table=None, chart=None, image=None):  # 记录所属章节序号与"是否本章首页"（供章节过渡页定位）
            isf = _first[0]
            _first[0] = False
            split_pages.append({
                # 拆页延续页标题**原样复用本节标题**——用户 2026-07-03 明令：同一标题内容做成多页时，
                # 不在标题后面加「（续）」，多页就是同一个标题重复出现。
                "title": pg["title"],
                "bullets": chunk,
                "table": table,
                "chart": chart,
                "image": image,   # T128：本页要贴的配图 {"ref","alt"}（无图＝None·零回归）
                "section_idx": sidx,
                "section_title": pg["title"],
                "section_first": isf,
                "layout_hint": pg.get("layout_hint"),  # 显式版式指令（#331）随页传到 render_content_page
            })

        if bs:
            # 版式判定**唯一真源**：拆页器与 render_content_page 共用 _decide_layout（#329）——这页只要会走
            # "自划版心、整页必放得下"的特殊/紧凑版式（数字卡/宫格/象限/时间线/双栏/清单/问答/漏斗…），就**整页不拆**；
            # 只有真按内容长度堆高、可能溢出的竖卡(cards_*)才进下面的拆页逻辑。原先这里另写一套 is_stats/is_bars/
            # is_composite + all_short 的"紧凑判定"，与 render 的判定**两套口径易漂移**：长内容的 SWOT 四象限会被
            # 这套误当竖卡、拆成两页（上半空、下半"（续）"）；归一到一处后根治（自动惠及时间线/清单/问答等所有特殊版式）。
            if _decide_layout(pg["title"], bs, forced=pg.get("layout_hint"))[0] not in ("cards_left", "cards_right"):
                _emit(bs)
            else:
                chunks: list[list[dict]] = []
                chunk: list[dict] = []
                used_h = 0
                for b in bs:
                    ch = _card_h(b["text"], CARD_COL_W) + CARD_GAP
                    if chunk and (len(chunk) >= MAX_BULLETS or used_h + ch > BODY_CARD_H):
                        chunks.append(chunk)
                        chunk, used_h = [], 0
                    chunk.append(b)
                    used_h += ch
                if chunk:
                    chunks.append(chunk)
                # 防"孤儿页"：最后一页只剩 1 条、且上一页有 ≥3 条时，从上一页挪一条下来凑成"…+2"——
                # 避免一条平行要点被吊在单独一页上、还退化成聚焦大字（如 4 条→3+1 改成 2+2，两页都成对照双栏，更均衡）。
                # 上一页只有 2 条则不动（挪了只是把孤儿移到上一页，3 条本就只能拆成 2+1、无更优解）。
                if len(chunks) >= 2 and len(chunks[-1]) == 1 and len(chunks[-2]) >= 3:
                    chunks[-1].insert(0, chunks[-2].pop())
                for _c in chunks:
                    _emit(_c)
        # 原生表格页：每张表各成一页（行多则按页拆、表头每页重复），与要点页分开排，干净不溢出。
        for _tb in page_tables:
            for _rows in _split_table_rows(_tb):
                _emit([], table=_rows)
        # 原生图表页：每张图各成一页，单独占版心、不与要点/表格挤一页，干净不溢出。
        for _ch in page_charts:
            _emit([], chart=_ch)
        # 配图页（T128）：每张图各成一页，整幅完整放进版心（等比不裁切），不与要点挤一页。
        for _ig in page_images:
            _emit([], image=_ig)
        # 底部收口金句：只挂到本页最后一张 emit 出的页（拆页时落在结论页；本页没 emit 出任何页则丢弃，零副作用，#333）。
        if pg.get("takeaway") and len(split_pages) > _n0:
            split_pages[-1]["takeaway"] = pg["takeaway"]

    # 目录：取各原始章节标题（拆页前），供生成"目录页"；少于 2 节则不必要做目录
    toc = [pg["title"] for pg in pages if pg["title"]]
    return {
        "title": (title or "").strip() or "演示文稿",
        "subtitle": cover_sub,
        "pages": split_pages,
        "toc": toc,
    }


def coalesce_reparsed_sections(pages):
    """把 _parse_outline 拆出的「同标题延续页」按 section_idx **合并回「每原始章节一页」**——
    仅供「PPT 在线编辑·反读兜底」用（#609 修右侧表单"差一页/错位"）。
    病根：反读一份**已有成品** .pptx 时，每张内容幻灯片先经 extract_pptx_outline 还原成一页，
    再 pages_to_markdown→_parse_outline **会二次拆页**（把本已是一张幻灯片的内容又按竖卡高度拆成多页），
    致可编辑页数(如 29) 多于成品内容幻灯片数(24)，而 infer_preview_roles 的 content 序号正是**按内容幻灯片
    逐张计**——两者一错位，缩略图第 k 张 ⇢ 右侧表单就落到第 k−Δ 页（越往后差得越多）。合并回 1:1 后，
    第 k 张内容幻灯片 ⇢ 第 k 页可编辑源，精确对号。
    合并规则：同一 section_idx 的各页 bullets 按 emit 顺序拼接；table/chart 收进 tables/charts 列表；
    标题取本节标题；layout_hint / takeaway 保留首见值。**返回新页列表**（浅拷贝，绝不改写输入·§5g）。
    没有 section_idx 标记的页（防御）各自独立成页、绝不误并。"""
    from collections import OrderedDict

    groups: "OrderedDict[object, dict]" = OrderedDict()
    seq = 0
    for pg in (pages or []):
        if not isinstance(pg, dict):
            continue
        key = pg.get("section_idx")
        if key is None:  # 无分节标记：各自独立成页（用递增 solo 键，绝不把无关页并到一起）
            seq += 1
            key = ("__solo__", seq)
        g = groups.get(key)
        if g is None:
            g = {"title": (pg.get("section_title") or pg.get("title") or "").strip() or "内容",
                 "bullets": [], "tables": [], "charts": [], "images": []}
            groups[key] = g
        for b in (pg.get("bullets") or []):
            g["bullets"].append(b)
        if pg.get("table"):
            g["tables"].append(pg["table"])
        if pg.get("chart"):
            g["charts"].append(pg["chart"])
        if pg.get("image"):
            g["images"].append(pg["image"])   # T128：配图同表格/图表一起收，反读兜底路径也不丢图
        if pg.get("layout_hint") is not None and "layout_hint" not in g:
            g["layout_hint"] = pg["layout_hint"]
        if pg.get("takeaway") and not g.get("takeaway"):
            g["takeaway"] = pg["takeaway"]
    out = []
    for g in groups.values():
        np = {"title": g["title"], "bullets": g["bullets"]}
        if g["tables"]:
            np["tables"] = g["tables"]
        if g["charts"]:
            np["charts"] = g["charts"]
        if g["images"]:
            np["images"] = g["images"]
        if "layout_hint" in g:
            np["layout_hint"] = g["layout_hint"]
        if g.get("takeaway"):
            np["takeaway"] = g["takeaway"]
        out.append(np)
    return out
