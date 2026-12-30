# -*- coding: utf-8 -*-
"""主题与命名族（2026-08-24 从 pptxgen.py 等价拆出·逐字节未动）：基础强调色常量（GOLD/COPPER/TEXT_LIGHT/CREAM/MUTED）＋
浅色专业主题 _LIGHT＋命名主题目录 _THEMES＋文档类型词表 _DOC_KINDS＋深浅判定 _wants_light／主题点名 _pick_theme／
中心词与标签萃取（_hub_center_label/_org_root_label/_doc_kind_label/_cover_chips/_bullet_provenance_name/_verbatim_name）＋
标题序号前缀剥离（_SECTION_NUM_RE/_strip_section_num）。pptxgen 原样再导出（渲染侧与既有测试访问面不变·零回归）。"""
import re

from .pptstyle import NAVY, NAVY_HI, MARGIN_X, MARGIN_Y, SLIDE_W, SLIDE_H
from .pptparse import _disp_len

GOLD = "B89A5E"         # 主强调：鎏金（标题强调条、小节标题、序号、目录编号、要点符号）
COPPER = "C9782A"       # 次强调：铜橙（少量点睛备用）
TEXT_LIGHT = "FFFFFF"   # 标题：白（深底上）
CREAM = "FFFFFF"        # 正文：纯白（用户 2026-07-03：深色背景上的文字一律纯白，灰白/暖白看不清）
MUTED = "FFFFFF"        # 辅助（页码/注释/轴标签）：深底上同为纯白，层级靠字号/粗细区分，不再用浅灰

_LIGHT = {
    "bg": "F4F7FC",       # 页底：极浅蓝灰
    "bg2": "FFFFFF",      # 渐变副色 / 亮面
    "title": "15263E",    # 标题：深海军蓝（浅底上）
    "body": "44516B",     # 正文：石板灰蓝
    "accent": "2E6FB7",   # 主强调：专业蓝（强调条 / 图标 / 编号 / 符号）
    "accent2": "1F4E79",  # 次强调：更深的蓝
    "dim": "6F7787",      # 辅助（页码/注释/页脚/次要说明）：可读的板岩灰蓝——白底对比≈4.5、仍浅于正文以分层（用户铁律：辅助字也要读得清；此前 98A4BA 白底只 2.5、看不清）
    "card": "FFFFFF",     # 卡片底：白
    "card_border": "D8E2F0",  # 卡片描边：浅蓝灰
}


def _wants_light(title: str, md: str, style: str | None) -> bool:
    """选主题（用户 2026-06-11）：默认按**内容**分——品牌手册/企业介绍等 → 浅色专业；路演/招商/会销等 → 深色大气。
    用户在 style 里点名"浅色/深色"则优先听用户（LOGO 品牌色那条在调用处单独处理：用 LOGO 色、不强制浅深）。"""
    s = style or ""
    # 1) 用户**明确点名**深/浅 → 最高优先。注意："科技感/炫酷/大气"这类**含糊氛围词不算"明确要深色"**，
    #    放到标题文档类型之后再作较弱信号——否则"高端大气的品牌手册"会被氛围词误判成深色（用户反复要品牌手册＝浅色）。
    if re.search(r"浅色|淡色|明亮|简约白|清爽|白底|留白|light|white", s, re.I):
        return True
    if re.search(r"深色|暗色|黑金|暗黑|深邃|墨黑|dark|black", s, re.I):
        return False
    t = title or ""
    # 2) **标题里的"文档类型"是最强信号**：品牌手册/画册/白皮书/介绍等天然浅色专业——
    #    绝不被"科技感/大气/高端"等含糊氛围词、或正文偶发的"招商/发布会"带偏（用户 2026-06-11 两次踩此坑）。
    if re.search(r"手册|画册|宣传册|图册|白皮书|说明书|档案|名录|介绍|简介|概况|文化", t):
        return True   # 品牌手册/企业介绍/公司简介… → 浅色专业
    if re.search(r"路演|招商|会销|发布会|峰会|誓师|融资|订货会|招募|动员会|加盟说明会", t):
        return False  # 路演/招商/会销… → 深色大气
    # 3) 标题没明示文档类型 → 含糊氛围词作**较弱**的深色信号
    if re.search(r"科技感|炫酷|大气深|暗调|高级灰|质感黑|酷黑", s, re.I):
        return False
    # 4) 再看正文开头的强信号
    head = (md or "")[:200]
    if re.search(r"路演|招商|会销|发布会|峰会|誓师|订货会|招募", head):
        return False
    # 注意：**不**把"方案/报告"当浅色信号——"解决方案/报告"在路演/会销等深色内容里太常见(用户:拿不准→深色)，
    #       只认真正"浅色文档型"词(手册/画册/白皮书/介绍/简介)。
    if re.search(r"手册|画册|宣传册|白皮书|介绍|简介", head):
        return True
    return False      # 拿不准 → 保持既有深色气质（不破坏已认可的路演风）


# 深色主题（默认/路演/会销；深海军蓝鎏金）。与 _LIGHT 同构，便于在 markdown_to_pptx 里按主题整套切换。
_DARK = {
    "bg": NAVY, "bg2": NAVY_HI, "title": TEXT_LIGHT, "body": CREAM,
    "accent": GOLD, "accent2": COPPER, "dim": MUTED,
    "card": NAVY_HI, "card_border": GOLD,
}

# —— 命名主题库（F2-1 主题扩充：由「深蓝鎏金/简约白蓝」两套扩到十余套精选主题）——
# 设计铁律（底座不动摇）：
#   ① 只看 style（用户对**调性/风格/配色**的明确要求，模型原话填进来的那段）。style 里点名某主题关键词 → 整套切到该主题；
#      **没点名 → _pick_theme 回 None**，照旧走「按文档类型自动深/浅」那条路，输出与既往**逐字节一致**（零回归）。
#   ② 命中只换**色板**（背景/卡片/文字/强调色），绝不碰排版坐标、母版、降级逻辑——确定性排版底座纹丝不动。
#   ③ 每套都给齐 9 个色键，与 _DARK/_LIGHT 同构，套进同一套嵌套排版函数即整图层跟随。
#   ④ light=True 让逐页配图走浅色调（set_light）、深色主题走深色调；用户在 style 里明确点「浅色/深色」会**压过**主题深浅倾向。
# 顺序＝匹配优先级（具体/强烈在前）。关键词刻意只收**用户会在"风格"里说出口的调性词/行业风**，
# 不收会和"红酒/科技公司名"等主体词撞车的裸字（如用「红色主题」不用裸「红」、用「智能制造」不用裸「智」）。
_THEMES = [
    # —— 深色系（深底 + 白标题 + **纯白正文/辅助**＋鲜明强调；用户 2026-07-03：深底文字不用灰白、一律纯白）——
    {"name": "墨黑金", "light": False,
     "kw": r"黑金|墨黑|奢华黑|暗金|金黑|轻奢黑|高奢",
     "pal": {"bg": "1A1714", "bg2": "2A2620", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "C9A24B", "accent2": "8C6D2F", "dim": "FFFFFF",
             "card": "2A2620", "card_border": "C9A24B"}},
    {"name": "中国红", "light": False,
     "kw": r"中国红|红色主题|红色调|党建|党政|红色文化|热血|誓师|动员大会|周年庆|庆典",
     "pal": {"bg": "2A0E10", "bg2": "3D1619", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "E0524D", "accent2": "D98E3A", "dim": "FFFFFF",
             "card": "3D1619", "card_border": "E0524D"}},
    {"name": "科技青", "light": False,
     "kw": r"科技|数字化|互联网|智能制造|人工智能|大数据|云计算|物联网|赛博|极客|未来感",
     "pal": {"bg": "08202B", "bg2": "103140", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "27C2D6", "accent2": "2E7CB7", "dim": "FFFFFF",
             "card": "103140", "card_border": "27C2D6"}},
    {"name": "极客紫", "light": False,
     "kw": r"紫色|紫调|创意|炫彩|潮流|元宇宙|区块链|电竞|游戏风|二次元",
     "pal": {"bg": "1A1330", "bg2": "281E45", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "9B7BEA", "accent2": "C264C8", "dim": "FFFFFF",
             "card": "281E45", "card_border": "9B7BEA"}},
    {"name": "暗夜绿", "light": False,
     "kw": r"森林绿|墨绿|生态|新能源|储能|碳中和|低碳|光伏|风电",
     "pal": {"bg": "0B1F17", "bg2": "143026", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "37B57E", "accent2": "2A8C63", "dim": "FFFFFF",
             "card": "143026", "card_border": "37B57E"}},
    {"name": "深商钢蓝", "light": False,
     "kw": r"金融|银行|证券|投资|基金|保险|咨询|审计|财税",
     "pal": {"bg": "18222E", "bg2": "263443", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "4A90C2", "accent2": "2E6FB7", "dim": "FFFFFF",
             "card": "263443", "card_border": "4A90C2"}},
    {"name": "工业琥珀", "light": False,
     "kw": r"工业风|智造|机械|重工|装备制造|工程机械|矿业|制造业",
     "pal": {"bg": "201810", "bg2": "30241A", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "E08A2E", "accent2": "C9782A", "dim": "FFFFFF",
             "card": "30241A", "card_border": "E08A2E"}},
    # —— 浅色系（浅底 + 深标题 + 白卡 + 饱和强调）——
    {"name": "暖橙活力", "light": True,
     "kw": r"暖色|暖橙|活力|零售|餐饮|美食|消费|电商|促销|快消",
     "pal": {"bg": "FFF6EE", "bg2": "FFFFFF", "title": "3A2418", "body": "6B5345",
             "accent": "E8772E", "accent2": "C9561A", "dim": "827569",
             "card": "FFFFFF", "card_border": "F5DEC9"}},
    {"name": "清新绿", "light": True,
     "kw": r"清新|健康|医疗|医美|大健康|教育|校园|培训|农业|食品",
     "pal": {"bg": "F1F9F3", "bg2": "FFFFFF", "title": "1B3A2A", "body": "46604F",
             "accent": "2FA567", "accent2": "1F7D4C", "dim": "6A7B71",
             "card": "FFFFFF", "card_border": "D2EBDA"}},
    {"name": "品牌粉", "light": True,
     "kw": r"粉色|粉调|美妆|彩妆|时尚|女性向|母婴|婚礼|婚庆|浪漫",
     "pal": {"bg": "FDF2F6", "bg2": "FFFFFF", "title": "3A1E2A", "body": "664B57",
             "accent": "D6557F", "accent2": "B23A66", "dim": "847279",
             "card": "FFFFFF", "card_border": "F3D6E0"}},
    {"name": "莫兰迪灰", "light": True,
     "kw": r"莫兰迪|性冷淡|极简灰|建筑设计|室内设计|工业设计",
     "pal": {"bg": "F4F4F2", "bg2": "FFFFFF", "title": "2A2A28", "body": "595954",
             "accent": "9C8866", "accent2": "6E6256", "dim": "777772",
             "card": "FFFFFF", "card_border": "E2E0DA"}},
    {"name": "暖金香槟", "light": True,
     "kw": r"香槟|米色|暖金调|酒店|红酒|庄园|轻奢金",
     "pal": {"bg": "FBF6EC", "bg2": "FFFFFF", "title": "3A2F1E", "body": "665A45",
             "accent": "B89A5E", "accent2": "8C7338", "dim": "7E7667",
             "card": "FFFFFF", "card_border": "EADFC8"}},
    {"name": "中式雅致", "light": True,
     "kw": r"中式|国风|古风|水墨|东方美学|禅意|茶道|传统文化|雅致",
     "pal": {"bg": "F7F3EC", "bg2": "FFFFFF", "title": "2B2B2B", "body": "595047",
             "accent": "A8332B", "accent2": "8C6A3F", "dim": "7F7668",
             "card": "FFFFFF", "card_border": "E6DCC8"}},
    # —— 深色系（扩充·2026-06-24 资产化）——
    {"name": "航天深空", "light": False,
     "kw": r"航天|航空|深空|星空|宇宙|卫星|国防|军工|火箭|空天|星辰",
     "pal": {"bg": "0D1130", "bg2": "181E47", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "5B8DEF", "accent2": "8C6FE0", "dim": "FFFFFF",
             "card": "181E47", "card_border": "5B8DEF"}},
    {"name": "酒红高定", "light": False,
     "kw": r"酒红|勃艮第|波尔多|高定|珠宝|奢品发布|暗酒红|酒红色",
     "pal": {"bg": "2A0F16", "bg2": "3E1822", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "C2566E", "accent2": "B08D57", "dim": "FFFFFF",
             "card": "3E1822", "card_border": "C2566E"}},
    {"name": "高级灰", "light": False,
     "kw": r"高级灰|炭灰|高级深灰|质感黑|酷黑|极简深|高级黑灰",
     "pal": {"bg": "1C1E22", "bg2": "2A2D33", "title": "FFFFFF", "body": "FFFFFF",
             "accent": "8FA0B3", "accent2": "6B7480", "dim": "FFFFFF",
             "card": "2A2D33", "card_border": "8FA0B3"}},
    # —— 浅色系（扩充·2026-06-24 资产化）——
    {"name": "商务蓝", "light": True,
     "kw": r"商务蓝|专业蓝|职场|办公风|通用商务|简约蓝|工作汇报|述职|蓝色商务|政务蓝",
     "pal": {"bg": "F2F6FB", "bg2": "FFFFFF", "title": "173049", "body": "47586B",
             "accent": "2E6DB4", "accent2": "1E4E86", "dim": "6B7885",
             "card": "FFFFFF", "card_border": "D4E1EF"}},
    {"name": "咖啡棕", "light": True,
     "kw": r"咖啡|拿铁|烘焙|手作|复古棕|怀旧|文创|书店|咖啡馆",
     "pal": {"bg": "F6F1EA", "bg2": "FFFFFF", "title": "3A2A1E", "body": "6B5648",
             "accent": "9C6B3F", "accent2": "73492A", "dim": "807569",
             "card": "FFFFFF", "card_border": "E7DBCB"}},
    {"name": "薄荷青", "light": True,
     "kw": r"薄荷|马卡龙|清爽|蓝绿|SaaS|松石绿|薄荷绿",
     "pal": {"bg": "EEF8F7", "bg2": "FFFFFF", "title": "14403B", "body": "466661",
             "accent": "16A89A", "accent2": "0E7E73", "dim": "667B78",
             "card": "FFFFFF", "card_border": "CFEAE6"}},
]


def _pick_theme(title: str, md: str, style: str | None):
    """命名主题选择（F2-1）：**只看 style**（用户对调性/风格/配色的明确要求，模型把原话填进来的那段）。
    style 里点名某主题关键词 → 返回该主题（含 light 与整套 9 键色板）；没点名 / style 为空 → None（回默认深/浅那条路，零回归）。
    刻意**不看标题/正文**：标题是「讲什么」（公司名常含『科技/医疗』），不该据此擅自改配色——主题须用户在风格里**主动点名**才切，最可预期。
    用户在 style 里同时明确点了「浅色/深色」→ 以它为准过滤：要浅色就跳过深色主题、反之亦然（拿不到合意主题就回 None 交给默认逻辑去落实深浅）。"""
    s = style or ""
    if not s.strip():
        return None
    # 用户从「风格」下拉里**直接点名某个主题** → 按主题名**精确命中**，稳稳切到那一套。
    #   这是下拉选风格能可靠生效的根：像「极客紫/暗夜绿/深商钢蓝/工业琥珀」这些名字并不在自己的 kw 里，
    #   只靠下面的 kw 关键词匹配会漏命中、甚至被别家抢（"极客紫"含"极客"会被科技青的 kw 抢走）。
    #   精确点名即用户**明确选择**：直接返回该主题（其自带 light 深浅即所选，不再受 force_light/force_dark 过滤）。
    #   零回归：自由填写的风格词（非某主题的完整名）走不到这里，照旧交给下方 kw 逻辑，输出与既往一致。
    picked = s.strip()
    for th in _THEMES:
        if picked == th["name"]:
            return th
    force_light = bool(re.search(r"浅色|淡色|明亮|简约白|清爽|白底|留白|light|white", s, re.I))
    force_dark = bool(re.search(r"深色|暗色|暗黑|深邃|dark|black", s, re.I))
    for th in _THEMES:
        if not re.search(th["kw"], s, re.I):
            continue
        if force_light and not th["light"]:
            continue  # 用户明确要浅色 → 跳过深色主题
        if force_dark and th["light"]:
            continue  # 用户明确要深色 → 跳过浅色主题
        return th
    return None


def _hub_center_label(title):
    """中心辐射版式（hub-and-spoke）的「核心圆」标签：从标题里萃取中心词——
    「以X为中心/为核心」取 X、「围绕X展开/布局/构建」取 X、「X枢纽/X中枢/X辐射」取前缀 X；
    都取不到、或萃出的是「中心 / 核心」这类方位词，回「核心」。纯函数、离线，便于单测。
    #336：先 _strip_section_num 去掉标题开头的分节序号（一、/九、/十二、…），否则「九、中心辐射能力」
    会被 `^(.{1,6}?)辐射` 萃成「九、中心」——核心圆里赫然印着段号前缀（真渲漏出过、与组织架构根节点同一类毛病）。"""
    t = _strip_section_num((title or "").strip())
    for pat in (r"以(.{1,8}?)为(?:中心|核心)", r"围绕(.{1,8}?)(?:展开|布局|构建|协同|打造)"):
        m = re.search(pat, t)
        if m and m.group(1).strip():
            return m.group(1).strip()
    m = re.search(r"^(.{1,6}?)(?:枢纽|中枢|辐射)", t)
    if m and m.group(1).strip():
        cand = m.group(1).strip()
        # #336：「中心辐射 / 核心辐射」是版式 descriptor，萃出的「中心 / 核心 / 中央…」是方位词、不是实体，
        # 当中心圆标签就成了同义反复（圆心写「中心」）——跟 _org_root_label 把纯结构词回退「总部」同理 → 回「核心」。
        if not re.fullmatch(r"中心|核心|中央|中枢|枢纽", cand):
            return cand
    return "核心"


def _org_root_label(title):
    """组织架构 / 树形层级版式的「根节点」标签：从标题里去掉"组织架构 / 结构图 / 股权结构"等尾缀，
    取前面的主体名（如「蓝海集团组织架构」→「蓝海集团」、「集团股权结构」→「集团」）；
    剥完为空、或剩下的仍是纯结构词（汇报关系 / 上下级 / 树形…）则回「总部」。纯函数、离线，便于单测。
    #336：先 _strip_section_num 去掉标题开头的分节序号（七、/十一、…），否则「七、组织架构」剥掉尾缀
    只剩「七、」——根节点框里赫然印着段号（真渲漏出过、与中心辐射核心圆同一类毛病、共用 _strip_section_num 一处真源）。"""
    t = _strip_section_num((title or "").strip())
    root = re.sub(
        r"(?:的)?(?:组织架构图|组织结构图|组织架构|组织结构|治理结构|股权结构|架构图|组织图|组织树|树形结构|架构|结构)$",
        "", t).strip(" 的")
    if (not root) or re.search(r"架构|结构|关系|层级|汇报|上下级|树形", root):
        return "总部"
    return root


# 封面"文档类型"双语小标签（参照参考封面"品牌手册 / BRAND MANUAL"，更有设计感）。顺序＝优先级（具体在前）。
_DOC_KINDS = [
    (("品牌手册", "宣传手册"), "品牌手册", "BRAND MANUAL"),
    (("画册",), "企业画册", "BROCHURE"),
    (("公司简介", "企业简介"), "公司简介", "COMPANY PROFILE"),
    (("企业介绍", "公司介绍", "企业概况", "公司概况"), "企业介绍", "COMPANY PROFILE"),
    (("品牌介绍", "品牌故事"), "品牌介绍", "BRAND STORY"),
    (("产品手册", "产品介绍"), "产品手册", "PRODUCT GUIDE"),
    (("白皮书",), "白皮书", "WHITE PAPER"),
    (("解决方案", "方案"), "解决方案", "SOLUTION"),
    (("报告",), "报告", "REPORT"),
    (("招商", "路演"), "招商路演", "ROADSHOW"),
    (("发布会",), "发布会", "LAUNCH EVENT"),
    (("简介",), "简介", "PROFILE"),
    (("手册", "说明书"), "手册", "MANUAL"),
    (("介绍",), "介绍", "INTRODUCTION"),
]


def _doc_kind_label(title: str):
    """从标题推断文档类型，给封面加一行双语小标签（如 品牌手册 / BRAND MANUAL）。无匹配回 None。
    若标题本身已含该中文类型词（如"…手册"已自带"手册"二字），则只回英文标签（zh 置空），
    避免封面上"手册 MANUAL"与下方标题"…手册"重复刺眼。"""
    t = title or ""
    for keys, zh, en in _DOC_KINDS:
        if any(k in t for k in keys):
            return ("" if zh in t else zh), en
    return None


def _cover_chips(sub: str):
    """封面副标题若是 2~4 个短词（顿号/中点/竖线/斜杠/逗号分隔、每词≤6 字）→ 当作**关键词条**排成胶囊
    （参照参考封面"全天候 ｜ 精准 ｜ 可靠"）。否则回 None（按普通副标题一行显示）。"""
    parts = [p.strip() for p in re.split(r"[、·•｜|/，,]+", sub or "") if p.strip()]
    if 2 <= len(parts) <= 4 and all(_disp_len(p) <= 6 for p in parts):
        return parts
    return None

# 字号层级表（§3.1，单位 pt）。同一套只取一档，强调用加粗/强调色而非放大。
SZ_COVER = 40
SZ_SUBTITLE = 18
SZ_SECTION = 32
SZ_TITLE = 26
SZ_TAKE = 13            # 内容页底部「收口金句/小结」一行（参照会销参考 PPT 每页底部一句 takeaway，#333）
SZ_AUX = 11

MAX_BULLETS = 6  # 内容页要点上限（§3.2 密度上限），超出自动拆页；=6 让"6 条短要点"能整页做 2×3 图标宫格（长文仍按高度自动拆，绝不溢出）

# 画幅与网格（§3.2，16:9，单位 EMU）。提为模块常量：排版与"换行行数估算/拆页"共用同一几何，保证一致。
BODY_TOP = MARGIN_Y + 1100000  # 内容页正文起始 y（标题区 + 标题下强调条之下）
# 正文可用高度换算成"行容量"：行高=字号×1.25，每条要点额外 12pt 段后距；留足余量后取保守上限。
LINE_CAP = 12  # 单页正文累计换行行数上限（配合 MAX_BULLETS=5，确保绝不竖向溢出 → 质检①）

# 底部「收口小结」文本框的版面几何（#333/#334）——**渲染画它**与**反读老 PPT 认它**共用同一处，绝不各写一份走偏（#620）。
#   反读兜底路靠这套**精确盒子**把底部收口小结从正文里认出来、还原回 pg["takeaway"]；正文卡片的盒子与它差着十万八千里，绝不误伤。










# —— 卡片几何模型（拆页与渲染**共用同一套**，保证"卡片高度随文字多少自适应、绝不溢出"）——
CARD_COL_W = int((SLIDE_W - 2 * MARGIN_X) * 0.47)  # 内容页"图隐一侧·卡片竖排另一侧"时的卡片列宽（半宽）
CARD_GAP = 150000         # 卡片间距
# 版心可用高度（已为右下角页码留出一条）；拆页据此把"卡片们的总高"控制在一页内。
BODY_CARD_H = SLIDE_H - BODY_TOP - MARGIN_Y - 330000
















def _bullet_provenance_name(p):
    """正文要点卡的『出身盖章』名 → 供 PPT 页内直接编辑（像 PowerPoint 点哪个字就在哪改）改回**源大纲同一条**要点。
    返回 "owl:bullet:{k}"（k＝该要点在源页里的绝对序号 _src·随拆页/错开版式都不错位）或 None（不该盖）。

    只有把**整条要点原文逐字**落进一个可编辑文本框的版式才盖（竖卡 / 横排 / 宫格 / 编号·无冒号整条 / 图标行·无冒号
    整条）——那样回读框里的字＝要点原文，改完写回**同一字段**、与右侧表单编辑同一处（§改一处先摸全链·同一逻辑只留一处）。
    拆成"标签＋说明"两块、或做成图表/数字卡数值的版式**不盖**（回读拼不回原文，盖了改回哪条含糊、还会错位）。
    折叠卡（父并子·文字＝「父：子」）与占位 / 无 _src 的一律不盖（改回哪条含糊 / 零回归·§5g 不引入需再过滤的脏数据）。"""
    if not isinstance(p, dict):
        return None
    src = p.get("_src")
    if isinstance(src, int) and not isinstance(src, bool) and not p.get("_folded"):
        return "owl:bullet:%d" % src
    return None


def _verbatim_name(p, shown_text):
    """页内直接编辑「自校验版」出身盖章：仅当这个文本框**原样**装了要点全文（shown_text 与要点原文一字不差）才盖
    owl:bullet:{k}，否则一律落空（返 None）。给语义版式（支柱 / 主次聚焦 / 象限 / 阶梯 / 组织树 / 箭头链 / 蜂巢 /
    清单 / 证言 / 荣誉 / 问答 / 漏斗…）用——这些版式同一个框在「无冒号」时装整条原文、在「标签：说明」时只装拆出的
    一截（标签**或**说明）；后者若也盖了章，改这框就会把「半截」当整条写回、悄悄吃掉另一半（§改一处先摸全链所指
    「最危险的静默改错」）。故这里拿「即将渲染进框的字符串」和要点原文比对：**一字不差才盖**，拆过 / 截过 / 换过 /
    重排过的自动落空、绝不误盖（§5g 从根上不引入需再过滤的脏章：回读拼不回原文就不认）。与 _bullet_provenance_name
    同一把尺（折叠卡 / 占位 / 无 _src 一律不盖），空框也不盖（无字可改、且与前端 nthNonEmptyBulletIndex 跳空同口径）。"""
    if not isinstance(p, dict) or not isinstance(shown_text, str):
        return None
    if not shown_text or shown_text != (p.get("text") or ""):
        return None
    return _bullet_provenance_name(p)

# 开头"序号前缀"匹配：只认**明确的序号记号**，绝不把「数字+纯空格」一律当序号——否则
# 「5 万元全案费用构成」这种"真实数量 + 中西文间距空格"的标题会被误吃掉开头的 5（用户
# 2026-07-13 截图实测：标题只剩「万元全案费用构成」）。分辨口径：
#   ① 数字/中文数字 + 顿号或冒号（、:：，绝不出现在真实数字里）           → 一律序号（"3：" "一、"）
#   ② 数字 + 点且点后非数字（"3." "3.目标" "3. 目标"）                    → 序号点（非小数点）
#   ③ 点分层级序号 "6.6"/"1.2.3" 且其后跟空白                            → 序号（"6.6万元"这类无空白小数不误伤）
#   ④ 中文数字 + 纯空白（"一 " "二 "）                                    → 序号（中文数字极少作带空格的真实数量前缀）
#   ⑤ 零填充两位数 + 纯空白（"01 " "02 "）                                → 明确序号
#   ⑥ 阿拉伯数字 + 纯空白且后面紧跟又一组数字（"66 02" "01 02 03"）        → 序号串
# 单个不带零填充的数字 + 纯空白 + 非数字正文（"5 万元""3 年规划""10 万件"）不匹配任何一条 → 保留（§5d 绝不丢内容）。
_SECTION_NUM_RE = re.compile(
    r"^\s*(?:"
    r"(?:\d{1,2}|[一二三四五六七八九十]{1,3})[、:：]+\s*"   # ①
    r"|\d{1,2}[.．](?!\d)\s*"                              # ②
    r"|\d{1,2}(?:[.．]\d{1,2})+\s+"                        # ③
    r"|[一二三四五六七八九十]{1,3}\s+"                      # ④
    r"|0\d\s+"                                            # ⑤
    r"|\d{1,2}\s+(?=\d)"                                  # ⑥
    r")"
)


def _strip_section_num(s: str) -> str:
    """去掉分节/页标题开头的"序号前缀"（如「01 」「02、」「一、」「3. 」，乃至「66 02 」「6.6 」这种**多重**序号）。
    用户两处实测：①目录会自带鎏金编号徽标，模型若又在标题里自编了号、目录就出现「01 | 01 背景」重号（2026-06-16）；
    ②内容页标题也不该带自动编号（2026-07-10 截图「66 02 确定第一期试点」）——一是有时会**重号**，二是**删一页就得把
    后面所有编号全改**、很麻烦。故把开头**多重**序号一并剥净（循环剥到收敛），目录页与内容页标题共用这一套。
    只在"数字/中文数字 + **明确序号记号**"时剥离，绝不误伤「3大痛点」「2024年」「5G应用」「一期试点」
    「5 万元全案费用构成」「3 年规划」「转化率提升3.5倍」等正常标题（§5d 绝不丢内容；纯空格分隔的单个非零填充数字＝真实数量，保留）。"""
    out = s or ""
    while True:
        nxt = _SECTION_NUM_RE.sub("", out, count=1)
        if nxt == out:  # 再没有可剥的开头序号 → 收敛（每次真剥至少吃掉「数字+分隔符」两字，绝不空转）
            return nxt
        out = nxt
