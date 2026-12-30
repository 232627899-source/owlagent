# -*- coding: utf-8 -*-
"""PPT 语义图标（篇22 · 设计升级）：用 PIL 画一组干净的**线性金色图标**
（旗帜/齿轮/盾牌/柱状图/人物/靶心/灯泡…），按要点文字关键词智能匹配，
替代单调的"数字编号"——参照用户会销母版"每个要点配一个贴意思的图标"。

全程 stdlib + PIL，离线确定性、可移植；图标以 **PNG 内嵌**进 pptx（不依赖字体、换机不丢、不变形）。
超采样 4× + LANCZOS 缩小做抗锯齿，线条圆润干净。"""
from __future__ import annotations

import io
import math

try:
    from PIL import Image, ImageDraw

    _OK = True
except Exception:  # noqa: BLE001
    _OK = False


def available() -> bool:
    return _OK


def _hex_rgb(h: str):
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


class _Pen:
    """归一化坐标(0~1)作画的细笔：线/圆/弧/多边形/实心，统一描边、圆角圆头。"""

    def __init__(self, draw, scale: int, color, w: int):
        self.d = draw
        self.s = scale
        self.c = color
        self.w = max(2, int(w))

    def _p(self, pt):
        return (pt[0] * self.s, pt[1] * self.s)

    def line(self, pts, close=False):
        ps = [self._p(p) for p in pts]
        if close:
            ps = ps + [ps[0]]
        if len(ps) >= 2:
            self.d.line(ps, fill=self.c, width=self.w, joint="curve")
        r = self.w / 2.0
        for x, y in ps:  # 圆头/圆角接点
            self.d.ellipse([x - r, y - r, x + r, y + r], fill=self.c)

    def circle(self, cx, cy, r, width=None):
        w = self.w if width is None else max(2, int(width))
        self.d.ellipse(
            [(cx - r) * self.s, (cy - r) * self.s, (cx + r) * self.s, (cy + r) * self.s],
            outline=self.c, width=w,
        )

    def disc(self, cx, cy, r):
        self.d.ellipse(
            [(cx - r) * self.s, (cy - r) * self.s, (cx + r) * self.s, (cy + r) * self.s],
            fill=self.c,
        )

    def arc(self, cx, cy, r, a0, a1):
        self.d.arc(
            [(cx - r) * self.s, (cy - r) * self.s, (cx + r) * self.s, (cy + r) * self.s],
            a0, a1, fill=self.c, width=self.w,
        )

    def fill_poly(self, pts):
        self.d.polygon([self._p(p) for p in pts], fill=self.c)

    def bar(self, x0, y0, x1, y1):
        xa, xb = sorted((x0 * self.s, x1 * self.s))
        ya, yb = sorted((y0 * self.s, y1 * self.s))
        self.d.rectangle([xa, ya, xb, yb], fill=self.c)


# —— 各图标几何（归一化 0~1，原点左上）。线性、克制、可辨识 ——
def _person(k, cx, hy, hr):
    k.circle(cx, hy, hr)
    sy = hy + hr * 1.9
    sw = hr * 1.7
    k.line([(cx - sw, sy + hr * 1.1), (cx - sw * 0.82, sy), (cx + sw * 0.82, sy), (cx + sw, sy + hr * 1.1)])


def _i_growth(k):
    k.line([(0.14, 0.76), (0.40, 0.52), (0.56, 0.62), (0.84, 0.32)])
    k.line([(0.69, 0.32), (0.84, 0.32), (0.84, 0.47)])


def _i_bolt(k):
    k.fill_poly([(0.58, 0.10), (0.30, 0.55), (0.47, 0.55), (0.42, 0.90), (0.72, 0.43), (0.53, 0.43), (0.62, 0.10)])


def _i_people(k):
    _person(k, 0.64, 0.40, 0.095)
    _person(k, 0.39, 0.36, 0.115)


def _i_user(k):
    _person(k, 0.50, 0.36, 0.135)


def _i_chart(k):
    k.line([(0.18, 0.16), (0.18, 0.82), (0.86, 0.82)])
    for x, h in [(0.28, 0.26), (0.44, 0.42), (0.60, 0.30), (0.76, 0.54)]:
        k.bar(x, 0.80, x + 0.085, 0.80 - h)


def _i_shield(k):
    k.line([(0.50, 0.14), (0.80, 0.26), (0.80, 0.52), (0.50, 0.86), (0.20, 0.52), (0.20, 0.26)], close=True)
    k.line([(0.37, 0.49), (0.47, 0.59), (0.65, 0.37)])


def _i_coin(k):
    k.circle(0.50, 0.50, 0.34)
    k.line([(0.39, 0.36), (0.50, 0.52), (0.61, 0.36)])
    k.line([(0.50, 0.52), (0.50, 0.68)])
    k.line([(0.40, 0.55), (0.60, 0.55)])
    k.line([(0.40, 0.62), (0.60, 0.62)])


def _i_stack(k):
    for dy in (0.0, 0.16, 0.32):
        k.line([(0.24, 0.30 + dy), (0.50, 0.20 + dy), (0.76, 0.30 + dy), (0.50, 0.40 + dy)], close=True)


def _i_gear(k):
    cx, cy, r = 0.50, 0.50, 0.24
    for i in range(8):
        a = i * 2 * math.pi / 8
        k.line([(cx + math.cos(a) * r, cy + math.sin(a) * r),
                (cx + math.cos(a) * (r + 0.11), cy + math.sin(a) * (r + 0.11))])
    k.circle(cx, cy, r)
    k.circle(cx, cy, 0.085)


def _i_copy(k):
    k.line([(0.22, 0.24), (0.55, 0.24), (0.55, 0.57), (0.22, 0.57)], close=True)
    k.line([(0.42, 0.42), (0.78, 0.42), (0.78, 0.80), (0.42, 0.80)], close=True)


def _i_target(k):
    k.circle(0.50, 0.50, 0.32)
    k.circle(0.50, 0.50, 0.18)
    k.disc(0.50, 0.50, 0.06)


def _i_flag(k):
    k.line([(0.30, 0.14), (0.30, 0.86)])
    k.fill_poly([(0.30, 0.18), (0.74, 0.27), (0.30, 0.42)])


def _i_book(k):
    k.line([(0.50, 0.27), (0.22, 0.33), (0.22, 0.74), (0.50, 0.69)])
    k.line([(0.50, 0.27), (0.78, 0.33), (0.78, 0.74), (0.50, 0.69)])
    k.line([(0.50, 0.27), (0.50, 0.69)])


def _i_doc(k):
    k.line([(0.30, 0.15), (0.61, 0.15), (0.72, 0.27), (0.72, 0.85), (0.30, 0.85)], close=True)
    k.line([(0.61, 0.15), (0.61, 0.27), (0.72, 0.27)])
    for y in (0.45, 0.57, 0.69):
        k.line([(0.40, y), (0.62, y)])


def _i_play(k):
    k.line([(0.17, 0.24), (0.83, 0.24), (0.83, 0.72), (0.17, 0.72)], close=True)
    k.fill_poly([(0.43, 0.36), (0.43, 0.60), (0.63, 0.48)])


def _i_network(k):
    c = (0.50, 0.50)
    pts = [(0.50, 0.20), (0.23, 0.74), (0.77, 0.74)]
    for p in pts:
        k.line([c, p])
    for p in pts:
        k.disc(p[0], p[1], 0.075)
    k.disc(c[0], c[1], 0.085)


def _i_clock(k):
    k.circle(0.50, 0.50, 0.34)
    k.line([(0.50, 0.50), (0.50, 0.30)])
    k.line([(0.50, 0.50), (0.65, 0.57)])


def _i_compass(k):
    k.circle(0.50, 0.50, 0.34)
    k.fill_poly([(0.50, 0.28), (0.59, 0.50), (0.50, 0.72), (0.41, 0.50)])


def _i_bulb(k):
    k.circle(0.50, 0.40, 0.22)
    k.line([(0.42, 0.63), (0.58, 0.63)])
    k.line([(0.43, 0.71), (0.57, 0.71)])
    k.line([(0.46, 0.79), (0.54, 0.79)])


def _i_star(k):
    pts = []
    for i in range(10):
        a = -math.pi / 2 + i * math.pi / 5
        r = 0.34 if i % 2 == 0 else 0.145
        pts.append((0.50 + math.cos(a) * r, 0.50 + math.sin(a) * r))
    k.line(pts, close=True)


def _i_check(k):
    k.circle(0.50, 0.50, 0.36)
    k.line([(0.33, 0.52), (0.46, 0.65), (0.68, 0.37)])


def _i_warn(k):
    k.line([(0.50, 0.16), (0.86, 0.80), (0.14, 0.80)], close=True)
    k.line([(0.50, 0.40), (0.50, 0.60)])
    k.disc(0.50, 0.70, 0.035)


def _i_diamond(k):
    k.line([(0.50, 0.18), (0.82, 0.50), (0.50, 0.82), (0.18, 0.50)], close=True)
    k.disc(0.50, 0.50, 0.05)


def _i_dot(k):  # 中性圆点：只当"要点符号"用，不承载具体含义——文字匹配不到语义图标时用它（不乱配）
    k.disc(0.50, 0.50, 0.15)
    k.circle(0.50, 0.50, 0.30, width=max(2, int(k.w * 0.7)))


def _i_link(k):  # 链接/合作（两环相扣）
    k.circle(0.40, 0.50, 0.16)
    k.circle(0.60, 0.50, 0.16)


def _i_globe(k):  # 全球/出海
    k.circle(0.50, 0.50, 0.32)
    k.line([(0.18, 0.50), (0.82, 0.50)])
    k.line([(0.50, 0.18), (0.50, 0.82)])
    k.arc(0.50, 0.50, 0.32, 250, 290)


def _i_leaf(k):  # 绿色/生态/可持续/农业
    k.line([(0.34, 0.74), (0.50, 0.30), (0.70, 0.50), (0.50, 0.70), (0.34, 0.74)])
    k.line([(0.40, 0.66), (0.58, 0.46)])


def _i_handshake(k):  # 合作/招商/共赢
    k.line([(0.18, 0.46), (0.40, 0.40), (0.50, 0.52), (0.60, 0.40), (0.82, 0.46)])
    k.line([(0.40, 0.40), (0.46, 0.62)])
    k.line([(0.60, 0.40), (0.54, 0.62)])


def _i_rocket(k):  # 启动/增长/上线
    k.line([(0.50, 0.16), (0.64, 0.40), (0.64, 0.64), (0.36, 0.64), (0.36, 0.40), (0.50, 0.16)], close=True)
    k.circle(0.50, 0.42, 0.07)
    k.line([(0.40, 0.64), (0.32, 0.80)])
    k.line([(0.60, 0.64), (0.68, 0.80)])


def _i_lock(k):  # 隐私/加密/权限
    k.line([(0.30, 0.46), (0.70, 0.46), (0.70, 0.80), (0.30, 0.80)], close=True)
    k.arc(0.50, 0.46, 0.16, 180, 360)
    k.disc(0.50, 0.62, 0.045)


def _i_layers(k):  # 分层/架构/中台：三层横向板叠放（与 stack 的菱形堆叠明显不同，避免同页撞脸）
    for y in (0.28, 0.46, 0.64):
        k.line([(0.22, y), (0.78, y), (0.78, y + 0.11), (0.22, y + 0.11)], close=True)


def _i_pie(k):  # 占比/份额/结构
    k.circle(0.50, 0.50, 0.32)
    k.line([(0.50, 0.50), (0.50, 0.18)])
    k.line([(0.50, 0.50), (0.78, 0.64)])


def _i_thermometer(k):  # 温度/测温/温度计/控温
    k.arc(0.50, 0.20, 0.04, 180, 360)
    k.line([(0.46, 0.20), (0.46, 0.64)])
    k.line([(0.54, 0.20), (0.54, 0.64)])
    k.disc(0.50, 0.72, 0.11)
    k.line([(0.50, 0.48), (0.50, 0.68)])


def _i_gauge(k):  # 仪表/表计/指针表/读数/计量
    k.circle(0.50, 0.52, 0.32)
    k.line([(0.50, 0.52), (0.68, 0.36)])
    k.disc(0.50, 0.52, 0.045)
    k.line([(0.50, 0.20), (0.50, 0.27)])
    k.line([(0.22, 0.52), (0.29, 0.52)])
    k.line([(0.78, 0.52), (0.71, 0.52)])


def _i_award(k):  # 专家/品牌/权威/认证/荣誉
    k.circle(0.50, 0.42, 0.20)
    k.disc(0.50, 0.42, 0.055)
    k.line([(0.40, 0.58), (0.34, 0.84), (0.46, 0.75)])
    k.line([(0.60, 0.58), (0.66, 0.84), (0.54, 0.75)])


def _i_factory(k):  # 工厂/制造/工业/生产
    k.line([(0.18, 0.78), (0.18, 0.50), (0.40, 0.62), (0.40, 0.44),
            (0.62, 0.56), (0.62, 0.40), (0.84, 0.40), (0.84, 0.78)], close=True)
    k.line([(0.26, 0.50), (0.26, 0.32), (0.32, 0.32), (0.32, 0.54)])


def _i_snow(k):  # 严寒/寒冬/低温
    for a in (0, 60, 120):
        dx = math.cos(math.radians(a)) * 0.30
        dy = math.sin(math.radians(a)) * 0.30
        k.line([(0.50 - dx, 0.50 - dy), (0.50 + dx, 0.50 + dy)])


def _i_sun(k):  # 盛夏/高温/暴晒/烈日
    k.circle(0.50, 0.50, 0.15)
    for a in range(0, 360, 45):
        dx, dy = math.cos(math.radians(a)), math.sin(math.radians(a))
        k.line([(0.50 + dx * 0.24, 0.50 + dy * 0.24), (0.50 + dx * 0.36, 0.50 + dy * 0.36)])


def _i_ruler(k):  # 准确/精度/校准/标定
    k.line([(0.22, 0.36), (0.78, 0.36), (0.78, 0.64), (0.22, 0.64)], close=True)
    for x in (0.32, 0.42, 0.52, 0.62, 0.72):
        k.line([(x, 0.36), (x, 0.47)])


def _i_signal(k):  # 传感/监测/信号/采集
    k.disc(0.50, 0.66, 0.06)
    k.arc(0.50, 0.66, 0.18, 200, 340)
    k.arc(0.50, 0.66, 0.30, 200, 340)
    k.arc(0.50, 0.66, 0.42, 200, 340)


def _i_eye(k):  # 可视/观测/巡检/洞察
    k.line([(0.20, 0.50), (0.50, 0.34), (0.80, 0.50), (0.50, 0.66)], close=True)
    k.circle(0.50, 0.50, 0.10)
    k.disc(0.50, 0.50, 0.04)


def _i_heart(k):  # 可靠/放心/用心/关爱
    k.fill_poly([(0.50, 0.74), (0.22, 0.47), (0.22, 0.36), (0.32, 0.27), (0.50, 0.37),
                 (0.68, 0.27), (0.78, 0.36), (0.78, 0.47)])


def _i_bell(k):  # 预警/告警/提醒/通知
    k.line([(0.33, 0.62), (0.33, 0.47), (0.50, 0.26), (0.67, 0.47), (0.67, 0.62)])
    k.line([(0.27, 0.62), (0.73, 0.62)])
    k.disc(0.50, 0.71, 0.04)
    k.disc(0.50, 0.26, 0.03)


# —— 中性装饰标记族（纯几何、**无任何具体语义**）：只当"要点符号"用，和 dot 一样不承载含义；
#    当一页里多条要点都匹配不到语义图标时，用它们轮换，免得"满页一个圆点"单调（绝非乱配）——
def _i_ring(k):  # 中性·空心圆
    k.circle(0.50, 0.50, 0.30)


def _i_square(k):  # 中性·圆角方
    k.line([(0.26, 0.26), (0.74, 0.26), (0.74, 0.74), (0.26, 0.74)], close=True)


def _i_triangle(k):  # 中性·三角（纯几何标记，非警告——无叹号、无外框）
    k.line([(0.50, 0.22), (0.78, 0.74), (0.22, 0.74)], close=True)


def _i_hexagon(k):  # 中性·六边形
    pts = [(0.50 + math.cos(math.pi / 6 + i * math.pi / 3) * 0.32,
            0.50 + math.sin(math.pi / 6 + i * math.pi / 3) * 0.32) for i in range(6)]
    k.line(pts, close=True)


_ICONS = {
    "growth": _i_growth, "bolt": _i_bolt, "people": _i_people, "user": _i_user,
    "chart": _i_chart, "shield": _i_shield, "coin": _i_coin, "stack": _i_stack,
    "gear": _i_gear, "copy": _i_copy, "target": _i_target, "flag": _i_flag,
    "book": _i_book, "doc": _i_doc, "play": _i_play, "network": _i_network,
    "clock": _i_clock, "compass": _i_compass, "bulb": _i_bulb, "star": _i_star,
    "check": _i_check, "warn": _i_warn, "diamond": _i_diamond, "dot": _i_dot,
    "link": _i_link, "globe": _i_globe, "leaf": _i_leaf, "handshake": _i_handshake,
    "rocket": _i_rocket, "lock": _i_lock, "layers": _i_layers, "pie": _i_pie,
    "thermometer": _i_thermometer, "gauge": _i_gauge, "award": _i_award, "factory": _i_factory,
    "snow": _i_snow, "sun": _i_sun, "ruler": _i_ruler, "signal": _i_signal,
    "eye": _i_eye, "heart": _i_heart, "bell": _i_bell,
    "ring": _i_ring, "square": _i_square, "triangle": _i_triangle, "hexagon": _i_hexagon,
}

# 中性装饰标记族（顺序即轮换次序，第一个仍是 dot 以保持与历史一致）：纯几何、无语义，可用于
# "同页多条都没语义匹配"时**轮换出不重样的要点符号**——绝不拿有含义的语义图标硬塞给不相干的文字。
_NEUTRAL_MARKERS = ("dot", "ring", "square", "hexagon", "triangle")

# 关键词 → 图标（命中即用、贴意思）。**顺序即优先级**：更具体/更强信号的放前面。
# 这是"模型没指定图标"时的确定性兜底；**命中不到绝不乱配——返回中性圆点 dot**（用户：图标要和文字契合，不许乱配）。
_KEYWORDS = [
    # —— 行业/物理强信号优先（科宏这类工业仪表内容靠它精准命中；放最前，先于泛化的商业词）——
    (("专家", "权威", "专注", "认证", "资质", "荣誉", "获奖", "领先", "标杆", "品牌", "专业", "匠心"), "award"),
    (("温度计", "测温", "温度", "控温", "温控", "热电偶", "感温", "测温度", "温升"), "thermometer"),
    (("指针表", "电子表", "仪表", "表计", "表盘", "读数", "计量", "量程", "仪器", "表头"), "gauge"),
    (("盛夏", "高温", "暴晒", "酷暑", "烈日", "耐高温", "炎热"), "sun"),
    (("严寒", "寒冬", "低温", "严冬", "零下", "冰冻", "耐寒", "极寒"), "snow"),
    (("准确", "精准", "精度", "校准", "标定", "精确", "误差", "准度", "一致"), "ruler"),  # 不放裸「准」：会误吞 标准/标准化/瞄准/批准/准备/准时 等非计量词，违背本表「命中不到绝不乱配」原则
    (("传感", "监测", "信号", "采集", "感知", "探测", "在线监测", "测点"), "signal"),
    (("预警", "告警", "报警", "警报", "越限"), "bell"),
    (("巡检", "可视", "观测", "看护", "盯防"), "eye"),
    (("可靠", "放心", "安心", "用心", "耐用", "稳"), "heart"),
    (("工厂", "制造", "工业", "生产", "产线", "车间", "智造", "厂"), "factory"),
    # 金融/医疗＝和"制造"同级的常见行业强信号：各有贴切现成图标（钱币/爱心），别再落到中性圆点。
    # 词都收敛到明确的金融/医疗语义（不放"健康/诊断"这类会误吞"健康发展/故障诊断"的泛词，守住本表"命中不到绝不乱配"）。
    (("金融", "银行", "理财", "证券", "保险", "信贷", "基金", "支付", "财富", "资管"), "coin"),
    (("医疗", "医院", "诊疗", "护理", "康复", "问诊", "医护", "病患", "临床"), "heart"),
    (("招商", "加盟", "代理商", "合伙", "共赢", "携手", "合作伙伴", "渠道商", "经销"), "handshake"),
    (("出海", "全球", "海外", "国际", "跨境", "全球化", "世界"), "globe"),
    (("启动", "上线", "发布", "起航", "起步", "腾飞", "开启", "出发"), "rocket"),
    (("效率", "提效", "高效", "敏捷", "省时", "提速", "快速", "秒级", "实时", "自动化"), "bolt"),
    (("增长", "提升", "提高", "上升", "增速", "放大", "业绩", "转化", "成效", "倍增", "翻倍"), "growth"),
    (("团队", "组织", "协作", "协同", "人才", "员工", "部门", "人员", "队伍"), "people"),
    (("客户", "用户", "会员", "顾客", "粉丝", "受众", "消费者", "买家"), "user"),
    (("流量", "私域", "社群", "触达", "互动", "连接", "关系", "链路", "网络", "公域"), "network"),
    # 集成/对接/打通＝"把两样东西连到一起"的强信号：正好配「两环相扣」的锁链环（link），别落到中性圆点。
    # 只收明确"连接/一体化"语义的词（不放"融合"这类偏"混合"的泛词，守住本表"命中不到绝不乱配"）；
    # 放在 network 之后：私域/链路等"流量关系"仍优先归 network，这里专收纯粹的"打通/集成"动作。
    (("对接", "集成", "打通", "贯通", "互通", "一体化", "联动", "整合", "接入"), "link"),
    (("数据", "分析", "洞察", "指标", "报表", "统计", "量化", "监测", "看板", "问数", "数字化"), "chart"),
    (("占比", "份额", "结构", "构成", "分布", "比例"), "pie"),
    (("加密", "隐私", "权限", "审计", "脱敏", "不出域", "保密", "授权"), "lock"),
    (("安全", "合规", "保障", "风险", "稳定", "可控", "可信", "防护", "兜底"), "shield"),
    (("成本", "价格", "定价", "省钱", "费用", "预算", "投入", "收益", "利润", "变现", "营收", "订阅", "付费", "回报"), "coin"),
    (("系统", "平台", "架构", "底座", "中台", "基建", "体系", "操作系统", "底层"), "stack"),
    (("分层", "层级", "模块", "组件", "叠加"), "layers"),
    (("工具", "能力", "功能", "技术", "引擎", "算法", "模型", "智能体", "工作流"), "gear"),
    (("复制", "拷贝", "可复制", "批量", "扩张", "规模", "规模化", "标准化", "沉淀", "可推广"), "copy"),
    (("落地", "部署", "实施", "执行", "推进", "试点", "陪跑", "交付", "搭建"), "flag"),
    (("目标", "方向", "聚焦", "定位", "核心", "痛点", "关键", "靶向"), "target"),
    (("决策", "判断", "选择", "路径", "策略", "方案", "规划", "蓝图", "指引"), "compass"),
    (("培训", "学习", "知识", "课程", "教育", "赋能", "成长", "手册", "答疑", "问答"), "book"),
    (("内容", "文案", "图文", "素材", "创作", "写作", "脚本", "海报", "稿件"), "doc"),
    (("直播", "视频", "音视频", "电商", "带货", "短视频", "录音", "会议", "转写", "纪要"), "play"),
    (("时间", "周期", "节奏", "时机", "阶段", "工期", "时长", "进度", "趋势", "未来"), "clock"),
    (("生态", "绿色", "环保", "可持续", "农业", "种植", "乡村", "低碳"), "leaf"),
    (("创新", "想法", "灵感", "思路", "新意", "点子", "洞见", "突破", "前沿"), "bulb"),
    (("价值", "亮点", "优势", "成果", "意义", "收获", "差异化", "独特", "壁垒"), "star"),
    (("结论", "总结", "小结", "一句话", "综上", "归纳", "建议", "做法", "推荐", "最佳实践"), "check"),
    (("误区", "错误", "陷阱", "误用", "难题", "挑战", "瓶颈", "切忌", "避免"), "warn"),
    (("环节", "重点", "要点", "举措", "维度", "方面"), "diamond"),
]


def icon_for_text(text: str) -> str:
    """按要点文字挑一个贴意思的图标名；**命中不到就返回中性圆点 dot——绝不按位置乱配语义图标**。"""
    t = text or ""
    for kws, name in _KEYWORDS:
        for kw in kws:
            if kw in t:
                return name
    return "dot"


def is_known(name) -> bool:
    """校验图标名是否在已知集合内（用于采信"模型为该要点指定的图标名"）。"""
    return isinstance(name, str) and name in _ICONS


def icon_for(text: str, seq: int = 0) -> str:
    """渲染层入口：按文字挑贴意思的图标；挑不到回中性圆点。seq 仅兼容旧签名、不再用于乱配。"""
    return icon_for_text(text)


# 同页撞色时的"分散池"：从这里挑一个**没用过的**，保证同页图标互不相同（用户：不能一样）。
_DISTINCT_POOL = (
    "star", "target", "flag", "compass", "bulb", "diamond", "check", "gear",
    "chart", "shield", "coin", "book", "doc", "clock", "pie", "layers", "link", "eye",
)


def _next_neutral(used: set) -> str:
    """从中性标记族里挑一个**没用过的**纯几何标记；都用过了（一页 >5 条都无语义匹配，极少）才回 dot。"""
    return next((m for m in _NEUTRAL_MARKERS if m not in used), "dot")


def _alternative(text: str, used: set) -> str:
    """同页**语义图标**撞了 → 换一个：优先用本要点文字命中的**其它**关键词图标；再不行从分散池挑没用过的；
    最后退到没用过的**中性标记**（纯几何、无语义）——绝不整页一个样、也绝不乱配。"""
    t = text or ""
    for kws, name in _KEYWORDS:
        if name in used:
            continue
        for kw in kws:
            if kw in t:
                return name
    for name in _DISTINCT_POOL:
        if name not in used:
            return name
    return _next_neutral(used)


def assign_icons(points) -> list:
    """给**同一页**的若干要点逐条定图标（用户：图标要与文字强关联、且同页不能重复）：
      ① 优先用"模型为该要点指定"的图标(p['icon']，已校验) → 关联最强；
      ② 否则按要点文字挑贴意思的关键词图标；
      ③ **同页去重**：语义图标撞了就换一个仍贴本要点的（先找本要点的其它语义匹配，再用分散池）；
         **匹配不到语义**的要点用**中性标记族**(dot/ring/square/hexagon/triangle)轮换，同页也不重样。
    关键：中性标记是**纯几何、无具体含义**的要点符号——这样既"不重样"，又绝不把有含义的语义图标
    硬塞给不相干的文字（与 icon_for_text「绝不按位置乱配」一致；用户"图标要和文字契合，不许乱配"）。
    极端情况（一页 >5 条都无语义匹配）中性标记用尽，才允许中性标记重复——也绝不退化成乱配语义图标。"""
    used: set = set()
    out = []
    for p in points:
        text = p.get("text", "") if isinstance(p, dict) else str(p)
        cand = None
        if isinstance(p, dict) and is_known(p.get("icon")):
            cand = p.get("icon")
        if not cand:
            cand = icon_for_text(text)
        if cand in _NEUTRAL_MARKERS:
            # 中性标记：同页若已用过同一个，就在中性族里换个没用过的纯几何标记（不重样、仍无语义）。
            if cand in used:
                cand = _next_neutral(used)
        elif cand in used:
            # 语义图标撞了 → 换一个仍贴本要点的语义图标（绝不退成乱配）。
            cand = _alternative(text, used)
        used.add(cand)
        out.append(cand)
    return out


_CACHE: dict = {}


# —— 图标**统一视觉大小**归一化（用户 2026-07-13 截图实测：竖排要点卡的图标圈里，各图标大小参差不齐——
#    signal 铺满 0.84、leaf 只占 0.44，同一个圈里看着一大一小）。根因＝每枚图标各按自己的幅面在 0~1 画布里
#    作画（有的贴边、有的很小）。修法＝画之前先量该图标几何包围盒、再整体等比缩放 + 平移，让**每一枚**的包围盒
#    最长边都落到同一目标尺寸、居中；描边线宽不随之缩放（各图标线重也随之趋于一致）。**一处收口、两个渲染后端
#    （PNG 进 pptx / SVG 进网页选择器）共用**——同一逻辑只留一处、一类毛病同类处一起修（用户铁律）。
_ICON_TARGET = 0.66  # 归一后每枚图标包围盒最长边的目标占比（0~1 画布）——取当前各图标最长边的中位数附近，改动最小又统一


class _BBoxPen:
    """量图标几何包围盒的"空笔"：与 _Pen / _SvgPen 同接口，但只记录 min/max、不真画。跑一遍图标函数即得包围盒，
    供归一化算等比缩放。个别图标（如 dot）会读 k.w 定制线宽，故给个名义 w，不影响包围盒（只用中心 + 半径）。"""

    w = 7

    def __init__(self):
        self.x0 = self.y0 = 1e9
        self.x1 = self.y1 = -1e9

    def _acc(self, x, y):
        if x < self.x0:
            self.x0 = x
        if y < self.y0:
            self.y0 = y
        if x > self.x1:
            self.x1 = x
        if y > self.y1:
            self.y1 = y

    def line(self, pts, close=False):
        for x, y in pts:
            self._acc(x, y)

    def circle(self, cx, cy, r, width=None):
        self._acc(cx - r, cy - r)
        self._acc(cx + r, cy + r)

    def disc(self, cx, cy, r):
        self._acc(cx - r, cy - r)
        self._acc(cx + r, cy + r)

    def arc(self, cx, cy, r, a0, a1):
        self._acc(cx - r, cy - r)   # 用整圆包围盒（保守、稳定；对"各图标统一大小"的目标无碍）
        self._acc(cx + r, cy + r)

    def fill_poly(self, pts):
        for x, y in pts:
            self._acc(x, y)

    def bar(self, x0, y0, x1, y1):
        self._acc(x0, y0)
        self._acc(x1, y1)

    def box(self):
        if self.x1 < self.x0:
            return None                 # 没画任何东西
        return (self.x0, self.y0, self.x1, self.y1)


class _XformPen:
    """把图标几何整体等比缩放 + 平移后**转发**给真正的笔（_Pen 或 _SvgPen）：让每枚图标包围盒统一大小、居中。
    圆 / 弧半径按同一比例缩放；描边线宽（k.w）不变、显式传入的 width 也原样透传（各图标线重趋于一致）。"""

    def __init__(self, target, s, ox, oy):
        self.t = target
        self.s = s
        self.ox = ox
        self.oy = oy

    @property
    def w(self):                        # 有图标（dot）读 k.w 定制线宽——转发真笔的线宽，缩放不改线重
        return self.t.w

    def _p(self, pt):
        return (pt[0] * self.s + self.ox, pt[1] * self.s + self.oy)

    def line(self, pts, close=False):
        self.t.line([self._p(p) for p in pts], close=close)

    def circle(self, cx, cy, r, width=None):
        x, y = self._p((cx, cy))
        self.t.circle(x, y, r * self.s, width=width)

    def disc(self, cx, cy, r):
        x, y = self._p((cx, cy))
        self.t.disc(x, y, r * self.s)

    def arc(self, cx, cy, r, a0, a1):
        x, y = self._p((cx, cy))
        self.t.arc(x, y, r * self.s, a0, a1)

    def fill_poly(self, pts):
        self.t.fill_poly([self._p(p) for p in pts])

    def bar(self, x0, y0, x1, y1):
        xa, ya = self._p((x0, y0))
        xb, yb = self._p((x1, y1))
        self.t.bar(xa, ya, xb, yb)


def _draw_normalized(fn, pen):
    """把图标 fn 画到 pen 上，但先量包围盒、再等比缩放 + 平移到统一大小并居中——各图标视觉大小一致。
    量不到几何 / 任何异常都退回原样直接画，绝不因归一化丢图标（稳健优先）。"""
    try:
        bb = _BBoxPen()
        fn(bb)
        box = bb.box()
        if not box:
            fn(pen)
            return
        m = max(box[2] - box[0], box[3] - box[1])
        if m <= 1e-6:
            fn(pen)
            return
        s = _ICON_TARGET / m
        cx = (box[0] + box[2]) / 2.0
        cy = (box[1] + box[3]) / 2.0
        fn(_XformPen(pen, s, 0.5 - cx * s, 0.5 - cy * s))
    except Exception:  # noqa: BLE001 归一化任何异常都退回原样画，绝不因它丢图标
        fn(pen)


def icon_png(name: str, color: str = "B89A5E", size: int = 220, weight: float = 0.072):
    """画一枚图标返回 PNG 字节（透明底、指定色描边）。带缓存。缺 PIL 返回 None。"""
    if not _OK:
        return None
    key = (name, color, size, round(weight, 4))
    if key in _CACHE:
        return _CACHE[key]
    fn = _ICONS.get(name) or _ICONS["diamond"]
    ss = 4
    canvas = size * ss
    img = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pen = _Pen(d, canvas, _hex_rgb(color) + (255,), int(canvas * weight))
    _draw_normalized(fn, pen)   # 归一化：每枚图标包围盒统一大小、居中（各图标视觉大小一致）
    img = img.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    b = buf.getvalue()
    _CACHE[key] = b
    return b


def all_names():
    return list(_ICONS.keys())


# —— SVG 渲染后端：与 _Pen 同接口，把**同一套图标几何**（0~1 归一坐标）emit 成内联 SVG 元素串 ——
#    单一几何、两个渲染目标（PNG 内嵌进 pptx / SVG 铺进网页图标选择器），绝不另画一套 art（用户：同一逻辑只留一处）。
#    纯字符串、**不依赖 PIL**（几何函数只调 _Pen 接口），故在线编辑的图标选择器在任何环境都能显示。
class _SvgPen:
    """归一化坐标(0~1)作画、emit SVG 图元的细笔（描边圆角圆头由根 <svg> 的 stroke-linecap/linejoin 统一给）。"""

    def __init__(self, scale: int = 100, color: str = "currentColor", w: int = 7):
        self.s = scale
        self.c = color
        self.w = max(2, int(w))
        self.parts: list = []

    def _p(self, pt):
        return (pt[0] * self.s, pt[1] * self.s)

    @staticmethod
    def _fmt(ps) -> str:
        return " ".join("%.2f,%.2f" % (x, y) for x, y in ps)

    def line(self, pts, close=False):
        ps = [self._p(p) for p in pts]
        if len(ps) < 2:
            return
        tag = "polygon" if close else "polyline"  # close＝闭合折线，用 polygon（描边、fill=none）
        self.parts.append(
            '<%s points="%s" fill="none" stroke="%s" stroke-width="%g"/>' % (tag, self._fmt(ps), self.c, self.w)
        )

    def circle(self, cx, cy, r, width=None):
        w = self.w if width is None else max(2, int(width))
        self.parts.append(
            '<circle cx="%.2f" cy="%.2f" r="%.2f" fill="none" stroke="%s" stroke-width="%g"/>'
            % (cx * self.s, cy * self.s, r * self.s, self.c, w)
        )

    def disc(self, cx, cy, r):
        self.parts.append(
            '<circle cx="%.2f" cy="%.2f" r="%.2f" fill="%s"/>' % (cx * self.s, cy * self.s, r * self.s, self.c)
        )

    def arc(self, cx, cy, r, a0, a1):
        # PIL 的角度＝图像坐标(y 向下)下从东向顺时针的度数；SVG 同为 y 向下，故 sweep=1（顺时针/角度增大方向）。
        x0 = (cx + r * math.cos(math.radians(a0))) * self.s
        y0 = (cy + r * math.sin(math.radians(a0))) * self.s
        x1 = (cx + r * math.cos(math.radians(a1))) * self.s
        y1 = (cy + r * math.sin(math.radians(a1))) * self.s
        large = 1 if (a1 - a0) % 360 > 180 else 0
        rr = r * self.s
        self.parts.append(
            '<path d="M %.2f %.2f A %.2f %.2f 0 %d 1 %.2f %.2f" fill="none" stroke="%s" stroke-width="%g"/>'
            % (x0, y0, rr, rr, large, x1, y1, self.c, self.w)
        )

    def fill_poly(self, pts):
        self.parts.append('<polygon points="%s" fill="%s"/>' % (self._fmt([self._p(p) for p in pts]), self.c))

    def bar(self, x0, y0, x1, y1):
        xa, xb = sorted((x0 * self.s, x1 * self.s))
        ya, yb = sorted((y0 * self.s, y1 * self.s))
        self.parts.append(
            '<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" fill="%s"/>' % (xa, ya, xb - xa, yb - ya, self.c)
        )


def icon_svg(name: str, color: str = "currentColor", weight: float = 0.072) -> str:
    """把一枚图标画成**内联 SVG** 字符串（与 icon_png 同一套几何、只换渲染后端＝零走样、无重复画法）。
    viewBox 固定 0~100、前端用 CSS 尺寸自适应；color 默认 currentColor（前端可用文字色主题化、选中态描成强调色）。
    纯字符串、不依赖 PIL；认不出的名回退 diamond（与渲染层一致，绝不空壳）。"""
    fn = _ICONS.get(name) or _ICONS["diamond"]
    scale = 100
    pen = _SvgPen(scale=scale, color=color, w=max(2, int(scale * weight)))
    _draw_normalized(fn, pen)   # 归一化：与 PNG 同一处收口，网页选择器里的图标也统一大小、居中
    return (
        '<svg viewBox="0 0 %d %d" xmlns="http://www.w3.org/2000/svg" '
        'fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">%s</svg>'
        % (scale, scale, "".join(pen.parts))
    )


# 图标中文标签（在线编辑选择器分组铺开、鼠标可读）：覆盖 _ICONS 全部图标；语义图标取贴意思的中文，中性标记取几何名。
_ICON_LABELS = {
    "growth": "增长", "bolt": "高效", "people": "团队", "user": "客户",
    "chart": "数据", "shield": "安全", "coin": "成本", "stack": "系统",
    "gear": "能力", "copy": "复制", "target": "目标", "flag": "落地",
    "book": "学习", "doc": "内容", "play": "音视频", "network": "连接",
    "clock": "时间", "compass": "决策", "bulb": "创新", "star": "亮点",
    "check": "结论", "warn": "风险", "diamond": "要点", "dot": "圆点",
    "link": "合作", "globe": "出海", "leaf": "生态", "handshake": "携手",
    "rocket": "启动", "lock": "隐私", "layers": "分层", "pie": "占比",
    "thermometer": "温度", "gauge": "仪表", "award": "权威", "factory": "工厂",
    "snow": "严寒", "sun": "高温", "ruler": "精度", "signal": "传感",
    "eye": "观测", "heart": "可靠", "bell": "预警",
    "ring": "圆环", "square": "方块", "triangle": "三角", "hexagon": "六边形",
}


def ppt_icon_catalog():
    """返回**图标目录**（每次都是独立副本，前端随便改也污染不到内部）：[{name, label, group, svg}, …]。
    供在线编辑「给要点配图标」选择器：label＝中文名；group＝语义图标/中性标记（前端分组铺开）；
    svg＝内联 SVG（与成品同一套几何、currentColor 可主题化）。覆盖 _ICONS 全部图标、纯几何生成不依赖 PIL。"""
    return [
        {
            "name": name,
            "label": _ICON_LABELS.get(name, name),
            "group": "中性标记" if name in _NEUTRAL_MARKERS else "语义图标",
            "svg": icon_svg(name),
        }
        for name in _ICONS
    ]
