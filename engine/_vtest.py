# -*- coding: utf-8 -*-
"""临时渲染验证：占位彩图替真实生图，快速出片看新版式（图标宫格/横排/竖卡/聚焦 + 语义金图标）。"""
import io, sys, hashlib, colorsys
from PIL import Image
from owlagent_engine import ppt_assets, pptxgen


def _img(seed: str, w=1280, h=720) -> bytes:
    hh = int(hashlib.md5(seed.encode("utf-8")).hexdigest(), 16) % 360
    c0 = tuple(int(v * 255) for v in colorsys.hsv_to_rgb(hh / 360.0, 0.5, 0.66))
    c1 = tuple(int(v * 255) for v in colorsys.hsv_to_rgb(hh / 360.0, 0.6, 0.36))
    img = Image.new("RGB", (w, h), c0)
    px = img.load()
    for y in range(h):
        for x in range(0, w, 3):
            t = ((y / h) + (x / w)) / 2
            col = tuple(int(c0[k] * (1 - t) + c1[k] * t) for k in range(3))
            for k in range(3):
                if x + k < w:
                    px[x + k, y] = col
    b = io.BytesIO(); img.save(b, "PNG"); return b.getvalue()


def _fake_generate_all(style_hint, section_titles):
    m = {}
    for s in section_titles:
        m.setdefault(s, _img(s))
    return _img("COVER"), m


ppt_assets.available = lambda: True
ppt_assets.generate_all = _fake_generate_all
ppt_assets.has_logo = lambda: False

TITLE = "企业 AI 业务操作系统 · 招商路演"
MD = """
公司不是缺说 AI，真正缺的是把能力做成系统的人。

## 四大核心能力
- 效率倍增
- 数据洞察
- 团队协同
- 安全合规

## 落地路径怎么走
- 先做经营诊断，明确最该用 AI 的业务环节与目标。
- 选取高频高价值场景做试点，快速跑出可见结果。
- 沉淀标准化流程与知识，逐步复制到全公司。
- 配套培训与陪跑，让团队真正用起来、用得好。
- 持续度量与优化，把短期成效变成长期能力。

## 落地三步走
- 先部署
- 再跑通
- 后复制

## 客户拿到的价值
- 经营分析从人工汇总变成自然语言秒级问数。
- 长音视频会议自动转写归纳，纪要待办一键成稿。
- 制度合同手册即问即答，答案可溯源到原文。
- 内容文案图文一站生成，创作效率成倍提升。

## 六大应用场景
- 经营分析
- 会议纪要
- 知识问答
- 内容创作
- 直播带货
- 私域运营

## 商业模式与定价
- 按部署规模与并发分层订阅，标准专业旗舰三档可选。
- 行业知识包与定制工作流增值服务，按需灵活组合。
- 私有部署一次交付长期使用，数据主权完全归属客户。

## 三大差异化优势
- 本地部署
- 全模态融合
- 能力可复制

## 实施与交付保障
- 标准化方法论，平均四周完成搭建到上线试运行。
- 专属客户成功经理全程陪跑，培训巡检持续优化。
- 全链路加密与权限审计，敏感数据不出域可追溯。
- 近期聚焦长任务稳定性，复杂分析稳定跑数小时不断。

## 一句话总结
- 先部署、先跑通、先见结果，再复制——这才是企业 AI 落地的关键。
"""

data = pptxgen.markdown_to_pptx(TITLE, MD, style=None, with_images=True, use_logo=False)
out = sys.argv[1] if len(sys.argv) > 1 else "_vtest.pptx"
with open(out, "wb") as f:
    f.write(data)
print("WROTE", out, len(data), "bytes")
