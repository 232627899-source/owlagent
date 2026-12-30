"""可编辑的试验记录和汇报页。定量数据来自同一张型号参数表。"""
from __future__ import annotations

import re

INK, ACCENT, MUTED = "13283B", "00685F", "42596C"
FONT = "Noto Sans SC"


def _condition(facts):
    if any("起升" in key or "举升" in key for key, _ in facts):
        return "最高起升高度取决于实际配置。须按门架、载荷中心和目标高度核对载荷曲线，不能据此认定可满载升至最高位。"
    return "手册参数仅用于筛选机型。实际工况、配置和试验标准须在现场确认。"


def _criterion(action):
    for terms, text in (
        (("叉孔", "进叉"), "叉尖与托盘底板是否干涉，识别失败后是否中止进叉。"),
        (("巷道", "转弯", "通道"), "最窄点需标在路线图上，测量范围包括货物外沿。"),
        (("上架", "横梁", "落托"), "托盘确认由横梁支承后再退叉，复核是否带动托盘。"),
        (("进梯", "出梯", "电梯"), "同时核对平层信号、门区状态及车辆实际运动方向。"),
    ):
        if any(k in action for k in terms):
            return text
    return "注明发生异常的位置、触发条件和复测方法。"


def _word(path, data, facts, checks):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor
    from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT

    doc = Document()
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.left_margin = section.right_margin = Cm(2.1)
    section.top_margin = section.bottom_margin = Cm(2.2)

    def para(value, size=11, color=INK, bold=False, *, p=None, after=5, before=0):
        p = p if p is not None else doc.add_paragraph()
        pf = p.paragraph_format
        pf.space_after, pf.space_before = Pt(after), Pt(before)
        pf.line_spacing = 1.18
        r = p.add_run(value)
        r.font.name, r.font.size, r.bold, r.font.color.rgb = FONT, Pt(size), bold, RGBColor.from_string(color)
        r._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), FONT)
        return p

    def head(text):
        para(text, 14, ACCENT, True, before=8).paragraph_format.keep_with_next = True

    def grid(rows, widths, height=.9):
        table = doc.add_table(rows=0, cols=len(widths))
        table.autofit = False
        for col, width in zip(table.columns, widths):
            col.width = Cm(width)
        for n, row in enumerate(rows):
            line = table.add_row()
            line.height = Cm(height if n else .85)
            line._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
            for cell, width, value in zip(line.cells, widths, row):
                cell.width = Cm(width)
                cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                bg = OxmlElement("w:shd")
                bg.set(qn("w:fill"), INK if n == 0 else "EFF4F7" if n % 2 else "F8FAFC")
                cell._tc.get_or_add_tcPr().append(bg)
                para(value, 10.5, INK if n else "FFFFFF", n == 0, p=cell.paragraphs[0], before=2, after=2)

    title, model = data["主题"], data["型号"]
    from .docgen import _set_new_office_properties
    _set_new_office_properties(doc.core_properties, title)
    para("现场评审     /     " + model, 9, MUTED, p=section.header.paragraphs[0])
    footer = para("试验计划     ·     现场结果由双方确认后填写                                        ", 9,
                  MUTED, p=section.footer.paragraphs[0])
    page = OxmlElement("w:fldSimple")
    page.set(qn("w:instr"), "PAGE")
    footer._p.append(page)
    para(title, 21, INK, True)
    para("按“" + " → ".join(data["动作"]) + "”的顺序逐项核对。现场试验前由双方约定测试工况、合格判据和中止条件。")
    head("选型依据")
    grid([("手册项目", "对应型号    " + model), *facts], [4.5, 12.3])
    para(_condition(facts), 10.5, MUTED, before=5)
    head("试验前需确认")
    para(data["待确认"].rstrip("。") + "。")
    head("现场试验顺序")
    for index, (action, check) in enumerate(zip(data["动作"], checks), 1):
        para(f"{index:02d}    {action}", 11.5, INK, True, after=1, before=3)
        para(check.rstrip("。") + "。" + _criterion(action), 10.5)
    doc.add_page_break()
    para("现场记录与复测", 21, INK, True)
    para("日期   ______________       地点   ______________       记录人   ______________")
    para("设备编号   _________________       配置与工况   ___________________________")
    head("核对现场条件")
    pending = [x.strip() for x in re.split("[、，；]", data["待确认"]) if x.strip()]
    grid([("核对项", "实测值与单位", "依据或负责人")] + [(x, "", "") for x in pending], [7, 5, 4.8], 1.04)
    head("逐项记录")
    grid([("动作", "双方约定值", "实测结果", "异常与复测编号")] + [
        (x, "", "", "") for x in data["动作"]], [5.2, 3.6, 3.6, 4.4], 1.28)
    head("下一步安排")
    para("结论     □  进入下一阶段      □  调整后复测      □  暂停，补齐资料")
    para("待办事项   ___________________________________________________________")
    para("责任人   ___________       复测日期   ___________       附件编号   ____________")
    para("现场代表   _____________________         项目代表   ______________________")
    doc.save(path)


def _slides(path, data, facts, checks, frames, photo):
    from PIL import Image
    from pptx import Presentation
    from pptx.util import Inches, Pt
    from pptx.dml.color import RGBColor
    from pptx.enum.text import MSO_AUTO_SIZE
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.oxml.xmlchemy import OxmlElement

    deck = Presentation()
    deck.slide_width, deck.slide_height = Inches(13 + 1/3), Inches(7.5)
    model, title = data["型号"], data["主题"]
    from .docgen import _set_new_office_properties
    _set_new_office_properties(deck.core_properties, title)

    def line(x, y, w, h=.017, color="D9E2E7"):
        rect = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(x), Inches(y), Inches(w), Inches(h))
        rect.fill.solid()
        rect.fill.fore_color.rgb = RGBColor.from_string(color)
        rect.line.fill.background()
        rect._element.spPr.append(OxmlElement("a:effectLst"))

    def text(x, y, w, h, value, size, color=INK, bold=False):
        shape = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
        tf = shape.text_frame
        tf.auto_size = MSO_AUTO_SIZE.NONE
        tf.word_wrap = True
        tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
        p = tf.paragraphs[0]
        p.space_after = Pt(0)
        p.line_spacing = 1.18
        run = p.add_run()
        run.text = value
        font = run.font
        font.name, font.size, font.bold = FONT, Pt(size), bold
        font.color.rgb = RGBColor.from_string(color)
        ea = OxmlElement("a:ea")
        ea.set("typeface", FONT)
        run._r.get_or_add_rPr().append(ea)

    def picture(image, x, y, w, h):
        with Image.open(image) as im:
            factor = min(w / im.width, h / im.height)
            ww, hh = im.width * factor, im.height * factor
        slide.shapes.add_picture(str(image), Inches(x + (w - ww) / 2), Inches(y + (h - hh) / 2),
                                 Inches(ww), Inches(hh))

    def page(topic):
        nonlocal slide
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        text(.67, .36, 10.5, .36, model + "     /     " + topic, 13, ACCENT, True)
        text(12.05, .36, .7, .36, f"{len(deck.slides):02d}", 13, MUTED)
        line(.67, .92, 11.99)

    slide = None
    page("现场评审")
    picture(photo or frames[0], 6.48, 1.22, 6.2, 5.45)
    line(.69, 2.08, .66, .07, ACCENT)
    text(.64, 2.28, 5.8, 1.67, title, 34 if len(title) <= 20 else 29, INK, True)
    for i, action in enumerate(data["动作"]):
        text(.69, 4.02 + .45 * i, .6, .4, f"{i + 1:02d}", 13, ACCENT, True)
        text(1.28, 3.98 + .45 * i, 5.2, .46, action, 16 if len(action) < 21 else 13, MUTED)
    text(.69, 6.64, 11.5, .42, "先核对工况与配置，再以现场试验记录决定下一步。", 15, ACCENT)
    for start in range(0, len(facts), 5):
        page("手册参数")
        text(.66, 1.19, 12, .72, "先确认设备配置和适用条件", 29, INK, True)
        for i, (key, value) in enumerate(facts[start:start + 5]):
            y = 2.28 + i * .72
            text(.72, y, 3.2, .53, key, 17, MUTED)
            text(4.11, y - .04, 8.4, .61, value, 20 if len(value) < 26 else 16, INK, True)
            line(.69, y + .55, 11.94)
        text(.7, 6.12, 11.9, 1.05, _condition(facts), 16, ACCENT, True)
    for n, (name, check, frame) in enumerate(zip(data["动作"], checks, frames), 1):
        page("动作验证")
        text(.66, 1.19, 12, .77, name, 29, INK, True)
        picture(frame, .68, 2.15, 7.57, 4.26)
        line(8.69, 2.29, .54, .07, ACCENT)
        text(8.69, 2.66, 3.86, .56, f"试验 {n:02d}    /    记录要点", 15, ACCENT, True)
        text(8.68, 3.18, 3.97, 2.12, check, 17 if len(check) <= 48 else 14)
        text(8.68, 5.45, 3.97, 1.11, _criterion(name), 13, MUTED)
        text(.69, 6.66, 11.8, .49, "三维动作示意    ·    以现场设备、实测尺寸及双方约定为准", 13, MUTED)
    page("现场确认")
    text(.66, 1.19, 12, .74, "试验前还需要哪些资料？", 29, INK, True)
    items = [x for x in re.split("[，、；]", data["待确认"]) if x]
    for i, item in enumerate(items[:6] if len(items) <= 6 else [data["待确认"]]):
        text(.71, 2.18 + .64 * i, .65, .5, f"{i + 1:02d}", 15, ACCENT, True)
        text(1.48, 2.1 + .64 * i, 10.91, 2.8 if len(item) > 36 else .59, item, 20)
    line(.67, 6.13, 11.98)
    text(.69, 6.42, 11.95, .78, "双方先约定判据和测量方法。异常项留存影像、指定责任人，复测后再签认。", 16, ACCENT, True)
    deck.save(path)


def create(root, output, photo, data, facts, checks, cuts):
    frames = [root / ("take_%05d.png" % (s["offset"] + s["count"] // 2)) for s in cuts]
    _word(output / "现场试验方案.docx", data, facts, checks)
    _slides(output / "现场评审.pptx", data, facts, checks, frames, photo)
