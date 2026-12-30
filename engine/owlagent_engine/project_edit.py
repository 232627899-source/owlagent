"""字幕对齐、保留原画边缘的实拍与三维混剪。素材标签由应用绘制，绝不拼接进滤镜语句。"""
from __future__ import annotations

from . import screencut, videoqa


_INK = "#0C2031"
_RED = "#EB3041"
_WHITE = "#FCFDFE"


def _line(action, fields, index):
    """两秒镜头只留一个可观察的动作，避免把完整的验收条款压在画面上。"""
    if fields.get("三维字幕"):
        return fields["三维字幕"][index]
    for terms, caption in (
        (("叉孔", "进叉"), "观察叉尖是否对准叉孔"),
        (("巷道", "转弯", "通道"), "测量货物外沿的最小净距"),
        (("上架", "横梁", "落托"), "核对横梁位置与退叉余量"),
        (("进梯", "出梯", "电梯"), "核对平层位置与进出方向"),
    ):
        if any(term in action for term in terms):
            return caption
    return action


def _balance(value, font, limit):
    """按字形宽度平衡两行。保留设备型号、带单位的数值及成对标点。"""
    import re
    if font.getlength(value) <= limit:
        return [value]
    # 在文案很长时优先换行，最后才整组缩小字体。
    choices = []
    for idx in range(1, len(value)):
        a, b = value[:idx].rstrip(), value[idx:].lstrip()
        if not a or not b or b[0] in "，。、：；?!？！,.)）%℃”」】" or a[-1] in "（(“「【":
            continue
        if re.search(r"[0-9a-zA-Z+./_-]$", a) and re.match(r"[0-9a-zA-Z+./_-]", b):
            continue
        if a[-1].isdigit() and re.match(r"(?:毫米|厘米|米|公斤|千克|吨|层|秒|台|次)", b):
            continue
        left, right = font.getlength(a), font.getlength(b)
        penalty = max(0, max(left, right) - limit) * 4
        reward = font.size * 2 if a[-1] in "，、；。,:：" else 0
        if b.startswith(("现场", "试验", "方案", "技术", "应用", "测试", "演示", "作业", "项目", "验证", "交付", "流程")):
            reward += font.size * 3
        choices.append((penalty + abs(left - right) - reward, a, b))
    if not choices:
        return [value]
    _, a, b = min(choices)
    return [a, b]


def _look(fields, count):
    style = fields.get("字幕样式", "自动")
    if style == "自动":
        return "章节" if count > 1 or "字幕样式" not in fields else "精简"
    return style


def _caption_geometry(width, face, caption):
    """按 1080 高度统一计算字形、行距和字幕底板，避让检测与最终绘制共用。"""
    from PIL import ImageFont
    wide = width >= 1420
    size = 39 if wide else 34
    inset = max(21, min(62, round(width * .032)))
    limit = max(100, min(width - 2*inset - 64, 1300))
    font = ImageFont.truetype(face, size)
    parts = _balance(caption, font, limit)
    advance = max(font.getlength(line) for line in parts)
    size = max(1, int(size * min(1., limit / max(1, advance))))
    scaled = ImageFont.truetype(face, size)
    text_width = round(max(scaled.getlength(line) for line in parts))
    leading = round(size * 1.36)
    box_h = round(size * 1.94) + leading * (len(parts)-1)
    x0 = max(0, round((width-text_width)/2) - 34)
    return parts, size, leading, box_h, x0


def _caption_location(samples, width=1920, caption=None):
    """比较真实字幕底板范围内的轮廓与运动。整镜共用一个位置。"""
    from PIL import ImageChops, ImageFilter, ImageStat
    if len(samples) < 2:
        return "下"
    edges = [s.filter(ImageFilter.FIND_EDGES) for s in samples]
    changes = [ImageChops.difference(a,b) for a,b in zip(samples, samples[1:])]

    def score(box):
        def peak(images):
            return max(ImageStat.Stat(frame.crop(box)).mean[0] for frame in images)
        return peak(edges) + peak(changes) * .7

    if caption and (face := screencut._bundled_subtitle_font()):
        _, _, _, h, x = _caption_geometry(width, face, caption)
        sw, sh = samples[0].size
        left = max(1, int(x * sw / width) - 1)
        top = 117 if width >= 1420 else 108
        bottom = 1032 if width >= 1420 else 995
        def region(y):
            return (left, max(1, int(y * sh / 1080)), sw-left, min(sh-1, int((y+h)*sh/1080)+1))
        low, high = score(region(bottom-h)), score(region(top))
        if low > 24 and high < low*.5:
            return "上"
        # 主体在下方，字幕带两处同样复杂时不反复调整。
        return "下"
    low = score((36, 76, 124, 87))
    return "上" if low > 48 and score((36, 9, 124, 20)) < low * .42 else "下"


def _shadow_detail(samples, fields):
    """只提升亮背景下大面积的近黑结构。整镜固定强度，保持纯黑、色度与白点。"""
    if fields.get("光影") == "原景" or fields.get("画质") != "精细":
        return False
    qualified = 0
    for frame in samples:
        hist = frame.crop((8, 10, 152, 80)).histogram()
        area = sum(hist)
        if sum(hist[5:32]) >= area * .045 and sum(hist[130:]) >= area * .25:
            qualified += 1
    return qualified > len(samples) // 2


def _grade(cut):
    if cut.get("暗部层次"):
        return ",format=yuv420p,lutyuv=y='val+14*pow(max(0,(val-16)/19),1.5)*exp(1.5*(1-max(0,(val-16)/19)))'"
    return ""


def _chapter_range(widths, active, available):
    """横幅放不下全部章节时按均衡的固定页分组。同页切镜不挪动标题。"""
    n = len(widths)
    if not 0 <= active < n or n < 2 or available <= 0:
        return None
    if sum(widths) <= available:
        return 0, n
    # 每页尽可能展示 3–6 个动作，避免最后一页只留下一个。太长时回退到单个标题。
    for pages in range((n + 5) // 6, n // 2 + 1):
        group = [(i*n//pages, (i+1)*n//pages) for i in range(pages)]
        if all(sum(widths[a:b]) <= available for a,b in group):
            return next((a,b) for a,b in group if a <= active < b)
    return None


def _hud(page, face, fields, active, heading, caption, titles, position):
    """全分辨率的章节导览与短字幕。导航不挤压画面，窄屏只显示当前章节。"""
    from PIL import Image, ImageDraw, ImageFont
    width, height = page.size
    layer = Image.new("RGBA", page.size)
    draw = ImageDraw.Draw(layer)

    def font(px):
        return ImageFont.truetype(face, px)

    def write(x, y, value, px, color=_WHITE, anchor="mm", weight=0):
        f = font(px)
        _, y0, _, y1 = draw.textbbox((0, 0), value, font=f, anchor=anchor)
        draw.text((x, round(y - (y0+y1)/2)), value, anchor=anchor, font=f, fill=color, stroke_width=weight)

    def fit(value, size, limit):
        return max(1, int(size * min(1, limit/max(font(size).getlength(value), 1))))

    # 连续章节共享字距、基线与左右边距。每次选用能完整放下的一组标签。
    total = len(titles)
    inset = max(21, min(62, round(width * .032)))
    wide = width >= 1420
    top = 85 if wide else 76
    draw.rectangle((0, 0, width, top-1), (8, 23, 36, 226))
    draw.rectangle((0, 0, 8, top-1), _RED)
    badge = f"{active+1:02d}"
    write(inset, top/2, badge, 28 if wide else 24, "#B9D0E0", "lm")
    x = inset + (69 if wide else 54)
    draw.rectangle((x - 21, top//2-12, x - 20, top//2+12), "#496274")
    title = fields.get("主题", heading)
    widths = [round(font(25).getlength(t)) + 43 for t in titles]
    group = _chapter_range(widths, active, width - x - inset - 450) if wide else None
    left = title if group else heading
    start, end = group or (0, 0)
    used = sum(widths[start:end])
    allowance = width - x - inset - (used + 55 if group else 0)
    write(x, top/2, left, fit(left, 31 if wide else 27, allowance), anchor="lm")
    if group:
        x = width - inset - used + 19
        for idx in range(start, end):
            space = widths[idx]
            write(x+space/2, top/2, titles[idx], 25, _WHITE if idx == active else "#A8BDCB")
            if idx == active:
                draw.rectangle((x+13, top-5, x+space-13, top-1), _RED)
            x += space
    elif total > 1:
        draw.rectangle((0, top-4, round(width * (active+1)/total), top-1), _RED)
    page.alpha_composite(layer)
    if not caption or caption in (left, heading):
        return
    # 字幕底板严格包围字形。数字、单位与中文按可见字形的中心线对齐。
    parts, size, leading, box_h, x0 = _caption_geometry(width, face, caption)
    bottom = top + 32 + box_h if position == "上" else height - (48 if wide else 85)
    center = bottom-box_h/2
    layer = Image.new("RGBA", page.size)
    draw = ImageDraw.Draw(layer)
    draw.rounded_rectangle((x0, bottom-box_h, width-x0, bottom), radius=11, fill=(7, 19, 30, 219),
                           outline=(216, 228, 240, 100))
    draw.rounded_rectangle((x0+1, bottom-box_h+14, x0+6, bottom-14), radius=2, fill=_RED)
    for j, t in enumerate(parts):
        write(width/2, center+(j-(len(parts)-1)/2)*leading, t, size)
    page.alpha_composite(layer)


def _plate(path, fields, label, number, total, *, cover=None, paired=False, real=None, source=None,
           cg_size=None, standalone=False, chapters=(), active=0, mask=None, position="下"):
    from PIL import Image, ImageDraw, ImageFont
    face = screencut._bundled_subtitle_font()
    if not face:
        raise ValueError("找不到随包字幕字体，请安装媒体组件")
    width = round(1080 * cg_size[0] / cg_size[1]) if standalone else 1920
    page = Image.new("RGBA", (width, 1080))
    style = _look(fields, total)
    if cover:
        strip = Image.new("L", (width, 1))
        strip.putdata([round(16 + 223 / (1 + (x / 810) ** 3.8)) for x in range(width)])
        wash = Image.new("RGBA", page.size, "#061522")
        wash.putalpha(strip.resize(page.size))
        page.alpha_composite(wash)
    draw = ImageDraw.Draw(page)

    def fit(value, size, space):
        font = ImageFont.truetype(face, size)
        length = font.getlength(value)
        if length > space:
            font = ImageFont.truetype(face, max(1, int(size * space / length)))
        return font

    def text(x, y, value, size, space, color=_WHITE, anchor="lm", weight=0):
        font = fit(value, size, space)
        _, y0, _, y1 = draw.textbbox((0, 0), value, font=font, anchor=anchor)
        draw.text((x, y - (y0 + y1) // 2), value, fill=color, font=font, anchor=anchor, stroke_width=weight)

    def lines(x, y, value, size, space, anchor="mm", weight=0):
        parts = _balance(value, ImageFont.truetype(face, size), space)
        common = min(fit(part, size, space).size for part in parts)
        for j, part in enumerate(parts):
            text(x, y + round((j - (len(parts) - 1) / 2) * common * 1.32),
                 part, common, space, anchor=anchor, weight=weight)

    if cover:
        draw.rectangle((96, 326, 180, 332), _RED)
        text(94, 385, fields["型号"], 31, 700, "#DBEAF3")
        title = fields["主题"]
        if len(title) <= 12 and len(title) > 8 and not any(word in title[3:] for word in ("现场", "作业", "演示", "方案")):
            text(90, 534, title, 66, 792, weight=1)
        else:
            lines(90, 532, title, 74, 788, anchor="lm", weight=1)
        text(94, 685, "系列实拍    /    三维动作对照" if fields.get("版式") == "对照" else "系列实拍    /    三维动作演示",
             30, 650, "#DAE3EB")
    elif style == "浮层" and not real and not paired:
        current = number - 1 if standalone else active
        _hud(page, face, fields, current, label, _line(label, fields, current),
             fields.get("动作") or [label], position)
    elif standalone and style != "无字幕":
        # 成像下方独立留白，全景、竖屏和特写均不覆盖轮组及接触阴影。
        caption = _line(label, fields, number - 1)
        heading = fields["主题"] if caption == label else label
        inset = min(56, max(16, width // 30))
        draw.rectangle((inset, 938, width - inset, 1062), _INK)
        if style == "章节" and width >= 1440:
            draw.rectangle((inset + 14, 977, inset + 20, 1035), _RED)
            text(inset + 44, 1006, f"{number:02d}   {heading}", 30, width * .28, "#BED2E1")
            x = round(width * .355)
            draw.rectangle((x, 982, x + 1, 1030), "#486274")
            lines((width - inset + x) // 2, 1007, caption, 40, width - inset - x - 62)
        else:
            if style == "章节":
                text(width // 2, 954, f"{number:02d}    {heading}", 23, width - inset * 2 - 20, "#BCD2E2", "mm")
            lines(width // 2, 1012 if style == "章节" else 1002, caption,
                  32 if width < 1000 else 38, width - inset * 2 - 20)
    elif not standalone:
        wide = (paired and source and cg_size and source["width"] >= 1.5 * source["height"]
                and cg_size[0] >= 1.5 * cg_size[1])
        if style == "章节":
            draw.rectangle((0, 0, 1919, 95), _INK)
            draw.rectangle((0, 0, 10, 95), _RED)
            kind = "动作对照" if paired else "系列实拍" if real else "三维演示"
            text(54, 47, f"{number:02d}   {kind}", 33, 385)
            font = ImageFont.truetype(face, 27)
            cells = [round(font.getlength(s)) + 64 for s in chapters]
            if 1 < len(chapters) and sum(cells) <= 1100:
                x = (1920 - sum(cells)) // 2
                for idx, (name, cell) in enumerate(zip(chapters, cells)):
                    text(x + cell // 2, 48, name, 27, cell, _WHITE if idx == active else "#ADC2D1", "mm")
                    if idx == active:
                        draw.rectangle((x + 18, 90, x + cell - 18, 95), _RED)
                    x += cell
            else:
                text(960, 47, label, 33, 1040, anchor="mm")
                draw.rectangle((912, 90, 1008, 95), _RED)
            note = "仅作流程参考" if real else fields["型号"]
            if paired and not wide:
                note = "左侧实拍    /    右侧三维"
            text(1864, 48, note, 25, 365, "#DFE7EF", "rm")
        if wide and style != "无字幕":
            from .project_pages import _criterion
            for x, title in ((480, "系列实拍"), (1440, "三维示意")):
                text(x, 190, title, 34, 600, anchor="mm")
            middle = 588 if style == "章节" else 540
            draw.rectangle((959, middle - 270, 961, middle + 269), "#667785")
            value = fields["三维字幕"][active] if fields.get("三维字幕") else _criterion(label).rstrip("。")
            lines(960, 970, value, 40, 1632)
        elif (not real or paired) and style != "无字幕":
            draw.rectangle((0, 984, 1919, 1079), _INK)
            lines(960, 1030, _line(label, fields, active), 41, 1650)
        if real and "注记" in real:
            # 遮注与画幅使用同一套定位，关闭新增字幕时仍保留明确指定的遮注。
            width = 960 if paired else 1920
            top_pad, bottom_pad = _margins(style, paired, True, wide)
            height = 1080 - top_pad - bottom_pad
            x, y = source["width"], source["height"]
            factor = min(width / x, height / y)
            sw, sh = int(x * factor / 2) * 2, int(y * factor / 2) * 2
            left, top, w, h = real["注记"]["area"]
            x0 = int((width - sw) / 2 + sw * left / 100)
            y0 = int(top_pad + (height - sh) / 2 + sh * top / 100)
            ww, hh = int(sw * w / 100), int(sh * h / 100)
            label = real["注记"]["label"]
            if hh < 28 or ImageFont.truetype(face, 20).getlength(label) > ww - 28:
                raise ValueError("注记区域过小，请缩短文字或加宽标注区")
            if mask:
                guard = Image.new("RGBA", page.size)
                draw = ImageDraw.Draw(guard)
            draw.rectangle((x0, y0, x0 + ww, y0 + hh), _INK)
            draw.rectangle((x0, y0, x0 + max(3, ww // 65), y0 + hh), _RED)
            text(x0 + ww // 2, y0 + hh // 2, label, min(36, int(hh * .4)), ww - 28, "white", "mm")
            if mask:
                guard.save(mask)
    if standalone and page.size != cg_size:
        page = page.resize(cg_size, Image.Resampling.LANCZOS)
    page.save(path)


def _margins(style, paired, real, wide):
    if style == "浮层" and not real:
        return 0, 0
    head = 96 if style == "章节" else 0
    foot = 96 if style != "无字幕" and (not real or paired and not wide) else 0
    return head, foot


def _timeline(cues, cuts, style, positions=None):
    real = [(i, None) for i in range(len(cues))]
    cg = [(None, i) for i in range(len(cuts))]
    if style == "对照":
        return [(i, i) for i in range(len(cuts))]
    if style == "分段":
        return real + cg
    if positions is not None and real:
        n = len(cg)
        if (len(positions) != len(real) or positions != sorted(positions)
                or positions[0] < 1 or positions[-1] > n + 1):
            raise ValueError("实拍位置与所选实拍、分镜数量不匹配")
        order = []
        i = 0
        for index in range(n + 1):
            while i < len(real) and positions[i] == index + 1:
                order.append(real[i])
                i += 1
            if index < n:
                order.append(cg[index])
        return order
    from itertools import zip_longest
    return [entry for pair in zip_longest(real, cg) for entry in pair if entry]


def _encode(cmd, target, *, cwd=None):
    cmd += ["-an", "-c:v", "libx264", "-crf", "16", "-preset", "fast", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", str(target)]
    if not screencut._run_render(cmd, str(target), cwd=cwd):
        raise ValueError(f"{target.stem} 编码失败，请检查源视频和媒体组件")


def _check(ff, path, expected, rate):
    videoqa.decode_media(ff, str(path))
    report = videoqa.probe_media(videoqa._ffprobe_bin(ff), str(path))["video"]
    flashes = videoqa.scan_flashes(ff, str(path))
    if abs((report["frame_count"] or 0) - expected) > 1 or abs((report["fps"] or 0) - rate) > .01:
        raise ValueError(f"{path.stem} 帧数或帧率不符合计划，已停止交付")
    if flashes.get("truncated"):
        raise ValueError(f"{path.stem} 超出完整验片范围，请分段制作")
    if flashes["suspects"]:
        raise ValueError(f"{path.stem} 存在疑似闪帧，请检查原片切点或动画光照")
    return report


def _join_mode(style, old, new, count, rate):
    """硬切保留连续动作。两段都有原片字卡时避免双重文字。"""
    if not old or count < max(8, round(rate * .55)) or style == "直切":
        return "直切"
    if style == "智能":
        if old == new or (old != "片头" and count < round(rate * 1.22)):
            return "直切"
        # 短动作保留入点，只有片头使用擦除。由三维返回实拍时避开烧录字幕。
        if old == "片头":
            return "擦除"
        return "直切" if new == "实拍" else "叠化"
    if style == "叠化" and old != "三维" and new != "三维":
        return "淡入淡出"
    return style


def _fit(width, height, canvas, top=0, fill=False):
    """在安全区等比缩放，保留镜头四边，不裁切机身、车轮及原片图文。"""
    if fill:
        # 只延展虚化的背景。实景主图保持原比例，画幅改变也不切掉设备边缘。
        prefix = f"matte{fill}"
        return (f"split=2[{prefix}fg][{prefix}bg];[{prefix}bg]"
                f"scale={max(2, width//16*2)}:{max(2, height//16*2)},gblur=sigma=5,"
                f"eq=brightness=-0.18:saturation=0.65,scale={width}:{height},setsar=1[{prefix}soft];"
                f"[{prefix}fg]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                f"force_divisible_by=2:flags=lanczos,setsar=1[{prefix}sharp];"
                f"[{prefix}soft][{prefix}sharp]overlay=(W-w)/2:(H-h)/2,"
                f"pad={width}:{canvas}:0:{top}:color=0x0C2031,setsar=1,format=yuv420p")
    return (f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=0x0C2031,"
            f"pad={width}:{canvas}:0:{top}:color=0x0C2031,setsar=1,format=yuv420p")


class _Reel:
    """每条素材只解码一次。用上一个末帧作过渡余量，不抽掉下一镜的动作帧。"""
    def __init__(self, base, rate, style):
        self.command = list(base)
        self.rate = rate
        self.style = style
        self.graph = []
        self.shots = []
        self.feeds = 0

    def feed(self, *args):
        self.command.extend(map(str, args))
        idx = self.feeds
        self.feeds += 1
        return f"[{idx}:v]"

    def add(self, stream, plate, kind, count):
        previous = self.shots[-1] if self.shots else {}
        mode = _join_mode(self.style, previous.get("kind"), kind, min(count, previous.get("count", count)), self.rate)
        span = min(count // 4, previous.get("count", count) // 4,
                   max(2, round(self.rate * (.28 if mode == "擦除" else .22))))
        self.shots.append(dict(kind=kind, stream=stream, card=self.feed("-i", plate) if plate else None,
                               count=count, mode=mode, span=span if mode != "直切" else 0))

    def finish(self, target):
        graph = self.graph
        clock = f"setsar=1,settb=AVTB,setpts=N/({self.rate}*TB)"
        joins = []
        for i, shot in enumerate(self.shots):
            stream = shot["stream"]
            count, mode, span = shot["count"], shot["mode"], shot["span"]
            after = self.shots[i + 1] if i + 1 < len(self.shots) else {}
            # 擦除仅作用于画面，沿竖直方向过渡。先把遮注合成进实拍，
            # 再从不含章节和动作文字的图层取末帧，避免两句文字拼在一起。
            if mode in ("叠化", "擦除"):
                effect = "fade" if mode == "叠化" else "wipeup"
                graph.append(f"[hold{i}]{stream}xfade=transition={effect}:duration={span/self.rate:.7f}:offset=0,"
                             f"trim=end_frame={count},format=yuv420p,{clock}[transition{i}]")
                stream = f"[transition{i}]"
            if after.get("mode") in ("擦除", "叠化"):
                graph.append(f"{stream}split[front{i}][tail{i}]")
                stream = f"[front{i}]"
                graph.append(f"[tail{i}]trim=start_frame={count-1}:end_frame={count},"
                             f"tpad=stop_mode=clone:stop={after['span']},{clock}[hold{i+1}]")
            if shot["card"]:
                card = shot["card"]
                if mode in ("擦除", "叠化"):
                    graph.append(f"{card}format=rgba,tpad=stop_mode=clone:stop={span},"
                                 f"fade=in:start_frame={max(0, span-4)}:nb_frames={min(4, span)}:alpha=1,"
                                 f"{clock}[type{i}]")
                    card = f"[type{i}]"
                graph.append(f"{stream}{card}overlay=eof_action=repeat,{clock}[card{i}]")
                stream = f"[card{i}]"
            extra = []
            if mode == "淡入淡出" or shot["kind"] == "片头" and self.style != "直切":
                extra.append(f"fade=in:s=0:n={max(2, span//2) if span else 7}:color=0x0C2031")
            if after.get("mode") == "淡入淡出":
                frames = max(2, after["span"] // 2)
                extra.append(f"fade=out:s={count-frames}:n={frames}:color=0x0C2031")
            if extra:
                graph.append(f"{stream}{','.join(extra)}[graded{i}]")
                stream = f"[graded{i}]"
            joins.append(stream)
        chain = "".join(joins)
        graph.append(f"{chain}concat=n={len(joins)}:v=1:a=0,{clock},fps={self.rate}[out]")
        # 竖屏长片与多机位混剪的滤镜常会超出 Windows 命令行长度限制。
        from tempfile import TemporaryDirectory
        from pathlib import Path
        with TemporaryDirectory(prefix="oa-edit-") as temp:
            path = Path(temp) / "filters.txt"
            path.write_text(";".join(graph), "utf-8")
            # 素材保持绝对路径。只缩短本次工作区生成的帧序列和字幕图路径。
            scratch = target.parent.parent
            cmd = self.command.copy()
            for i, arg in enumerate(cmd):
                if i and cmd[i-1] == "-i" and Path(arg).parent == scratch and arg.endswith(".png"):
                    cmd[i] = Path(arg).name
            _encode(cmd + ["-/filter_complex", str(path), "-map", "[out]"], target, cwd=str(scratch))

    def log(self):
        return [{"内容": s["kind"], "帧数": s["count"], "转场": s["mode"], "过渡帧数": s["span"]}
                for s in self.shots]


def _window(cues, timeline, index, reference):
    """连续实拍按下句起点衔接。跨段时给原片淡入淡出的字卡留出边界。"""
    a = timeline[index][0]
    real = cues[a]
    start, end = real["start_s"], real["end_s"]
    previous = timeline[index-1][0] if index else None
    following = timeline[index+1][0] if index+1 < len(timeline) else None
    before = [c["end_s"] for c in reference if c["start_s"] < start and abs(c["end_s"] - start) < .28]
    later = [c["start_s"] for c in reference if c["start_s"] > start]
    real.pop("连续原声", None)
    guard = min(.16, (end-start) * .1)
    if before and (previous is None or abs(cues[previous]["end_s"] - start) >= .28):
        start += guard
    if later and min(later) < end + .28:
        edge = min(later)
        if following is not None and cues[following]["start_s"] == edge:
            if edge <= end:
                real["连续原声"] = True
            end = min(end, edge)
        else:
            end = min(end, edge - guard)
    real["剪辑区间秒"] = [round(start, 4), round(end, 4)]
    return start, end - start


def edit_plan(fields, cues, cuts, fps, video=None, reference=None):
    """在发起渲染前按输出帧率核算整条混剪，包含片头、取整和旁白所需的首尾画面。"""
    from . import project_audio
    timeline = _timeline(cues, cuts, fields.get("版式", "交替"), fields.get("实拍位置"))
    rate = 30
    cover = (round(max(1.6, min(2.4, cuts[0]["count"] / fps)) * rate)
             if cues and _look(fields, len(timeline)) != "无字幕" else 0)
    clock = []
    if cues:
        for n, (a, b) in enumerate(timeline):
            lead = tail = 0
            if a is not None:
                start, duration = _window(cues, timeline, n, reference or cues)
                if video and video.get("使用原声"):
                    lead, tail = project_audio.handles(cues[a], timeline, n, rate)
            else:
                start, duration = 0., cuts[b]["count"] / fps
            frames = round(duration * rate)
            if frames < 2:
                raise ValueError("所选字幕重叠或片段过短，请核对时间轴")
            clock.append((start, duration, lead, tail, frames + lead + tail))
        if cover + sum(item[-1] for item in clock) > 21600:
            raise ValueError("混剪超过 21600 帧的验片上限，请缩短或分段制作")
    return timeline, rate, cover, clock


def produce(ff, root, source, output, fields, cues, cuts, fps, video=None, reference=None):
    from PIL import Image, ImageChops, ImageStat

    # 工程可能有关键帧但无可见运动，或机位被遮挡。比较实际成像而非只看时间线。
    for index, cut in enumerate(cuts):
        samples = []
        for i in (0, cut["count"] // 2, cut["count"] - 1):
            with Image.open(root / ("take_%05d.png" % (cut["offset"] + i))) as frame:
                design_width = round(1080 * frame.width / frame.height)
                samples.append(frame.convert("L").resize((160, 90)))
        if min(ImageStat.Stat(s).stddev[0] for s in samples) < 4:
            raise ValueError(f"机位 {cut['name']} 有空白帧")
        change = max(ImageStat.Stat(ImageChops.difference(samples[0], im)).mean[0] for im in samples[1:])
        if change < .4:
            if not fields.get("完整机位"):
                raise ValueError(f"机位 {cut['name']} 画面近乎静止，请改用有动作的机位")
            cut["画面提示"] = "画面近乎静止，已按指定帧段保留，请确认是否需要静帧"
        cut["change"] = round(change, 2)
        cut["暗部层次"] = _shadow_detail(samples, fields)
        if fields.get("字幕样式") == "浮层":
            text = _line(fields["动作"][index], fields, index)
            cut["字幕位置"] = _caption_location(samples, design_width, text)
    base = [ff, "-hide_banner", "-loglevel", "error", "-y", "-nostdin"]
    cg = output / "三维动作.mp4"
    main = output / "现场讲解.mp4"
    frames_path = str(root / "take_%05d.png")
    timeline, rate, cover_count, clock = edit_plan(fields, cues, cuts, fps, video, reference)
    style = _look(fields, len(timeline))
    transition = fields.get("转场", "智能")
    with Image.open(root / "take_00000.png") as preview:
        cg_size = preview.size

    def take(reel, cut):
        return reel.feed("-framerate", fps, "-start_number", cut["offset"],
                         "-t", f"{cut['count'] / fps:.8f}", "-i", frames_path)

    def timed(source_id, rate, count, speed=1., lead=0, tail=0):
        # 先提高时间基精度，避免对照版变速后在源时间基上提前取整、错帧。
        tolerance = max(3, round(speed * rate / fps) + 2)
        return (f"{source_id}settb=AVTB,setpts=(PTS-STARTPTS)*{speed:.9f},fps={rate},"
                f"tpad=start_mode=clone:start={lead}:stop_mode=clone:stop={tolerance+tail},trim=end_frame={count},settb=AVTB,setpts=N/({rate}*TB)")

    # 两个版本分别从原始帧合成，永不把独立版的字卡压进讲解片。
    standalone = _Reel(base, fps, transition)
    sw, sh = cg_size
    fill = fields.get("画幅") == "满幅"
    content = (int(sh * .86) // 2 * 2) if style not in ("无字幕", "浮层") else sh
    for idx, cut in enumerate(cuts, 1):
        plate = None
        if style != "无字幕":
            plate = root / f"action_{idx}.png"
            _plate(plate, fields, fields["动作"][idx-1], idx, len(cuts), cg_size=cg_size, standalone=True,
                   position=cut.get("字幕位置", "下"))
        image = timed(take(standalone, cut), fps, cut["count"]) + _grade(cut)
        standalone.graph.append(f"{image},{_fit(sw, content, sh, fill=idx if fill and content != sh else False)}[a{idx}]")
        standalone.add(f"[a{idx}]", plate, "三维", cut["count"])
    standalone.finish(cg)
    cg_info = _check(ff, cg, sum(c["count"] for c in cuts), fps)
    if not cues:
        return {"三维": cg_info, "剪辑": {"独立": standalone.log()}}
    reel = _Reel(base, rate, transition)
    if style != "无字幕":
        cover = root / "title.png"
        _plate(cover, fields, "", 0, len(timeline), cover=True)
        count = cover_count
        duration = count/rate
        image = timed(take(reel, cuts[0]), rate, count, duration * fps / cuts[0]["count"])
        reel.graph.append(f"{image},scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,"
                          "crop=1920:1080,setsar=1,format=yuv420p[cover]")
        reel.add("[cover]", cover, "片头", count)
    for n, (a, b) in enumerate(timeline, 1):
        paired = a is not None and b is not None
        real = cues[a] if a is not None else None
        anim = cuts[b] if b is not None else None
        start, duration, lead, tail, frames = clock[n-1]
        wide = paired and video and video["width"] >= video["height"] * 1.5 and sw >= sh * 1.5
        top, bottom = _margins(style, paired, bool(real), wide)
        width = 960 if paired else 1920
        frame_fit = _fit(width, 1080 - top - bottom, 1080, top, fill=n if fill and not real and (top or bottom) else False)
        layers = []
        for is_real, item in ((True, real), (False, anim)):
            if not item:
                continue
            if is_real:
                key = reel.feed("-ss", f"{start:.5f}", "-t", f"{duration:.6f}", "-i", source)
            else:
                key = take(reel, item)
            dest = f"[s{reel.feeds}]"
            if is_real:
                image = timed(key, rate, frames, lead=lead, tail=tail)
            else:
                speed = frames * fps / (rate * anim["count"]) if paired else 1.
                image = timed(key, rate, frames, speed) + _grade(anim)
            reel.graph.append(f"{image},{frame_fit}{dest}")
            layers.append(dest)
        card = None
        mask = root / f"mask_{n}.png" if real and "注记" in real else None
        if style != "无字幕" or real and "注记" in real:
            card = root / f"key_{n}.png"
            chapters = fields["动作"] if anim else fields["实拍"]
            active = b if anim else a
            _plate(card, fields, chapters[active], n, len(timeline), paired=paired, real=real, source=video,
                   cg_size=cg_size, chapters=chapters, active=active, mask=mask,
                   position=(anim or {}).get("字幕位置", "下"))
        if paired:
            reel.graph.append("".join(layers) + f"hstack=inputs=2,fps={rate},settb=AVTB,setpts=N/({rate}*TB)[pair{n}]")
        composite = f"[pair{n}]" if paired else layers[0]
        if mask:
            overlay = reel.feed("-i", mask)
            reel.graph.append(f"{composite}{overlay}overlay=eof_action=repeat,setsar=1,settb=AVTB,"
                              f"setpts=N/({rate}*TB)[protected{n}]")
            composite = f"[protected{n}]"
        reel.add(composite, card if style != "无字幕" else None, "对照" if paired else "实拍" if real else "三维", frames)
    reel.finish(main)
    length = sum(s["count"] for s in reel.shots)
    audio = None
    if video and video.get("使用原声"):
        from . import project_audio
        rows = project_audio.dialogue(timeline, cues, reel.shots, rate, reference or cues)
        audio = project_audio.mix(ff, source, main, rows, length/rate, fields.get("配乐区间"))
    return {"三维": cg_info, "音轨": audio,
            "讲解": _check(ff, main, length, rate),
            "剪辑": {"独立": standalone.log(), "讲解": reel.log()}}
