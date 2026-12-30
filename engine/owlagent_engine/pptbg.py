# -*- coding: utf-8 -*-
"""「重绘背景·就地换」：在**已生成的成品 .pptx** 上，只把某几页的满幅背景图换成新图，其余一切逐字节不动。

用户 2026-07-10：「重绘背景」也改成直接在成品上换——不再重渲草稿。
和「页内直接编辑」同一套哲学（换字不换框）：这里是**换图不换框**。保留原 <p:pic> 元素（位置/尺寸/层级/所有其它形状原样），
只把它的 blip r:embed 指向**新图片部件**、按新图长宽比重算 cover 裁切。故换完背景后：
  · 所有**非背景**形状（文字框等）的 shape_id 逐个不变 → 页内直接编辑按 shape_id 记的每处改动依旧句句有效；
  · 预览（直读这份新字节）与成品分毫不差。

与 pptxgen.place_cover_picture 同一套 cover 裁切逻辑（等比铺满、绝不变形）；与 pptxgen._full_bleed_blob 同一套满幅背景判定
（定位≈(0,0)、尺寸≈整页、2% 容差），只是返回形状本身以便就地换图。

缺 python-pptx 抛 ImportError 由调用方降级；缺 PIL 时坏图判不出长宽 → 该页跳过（绝不换成坏图）。
"""
import io


def _img_wh(data):
    """新背景图的像素宽高；拿不到（坏图 / 非图片字节 / 缺 PIL）返回 (0, 0)，由调用方跳过该页（绝不换成坏图）。"""
    try:
        from PIL import Image
        with Image.open(io.BytesIO(bytes(data))) as im:
            return int(im.width), int(im.height)
    except Exception:  # noqa: BLE001
        return 0, 0


def _find_full_bleed_pic(shapes, W, H):
    """在一页里找**满幅背景图片**（引擎 place_cover_picture 铺的那张：定位≈(0,0)、尺寸≈整页），返回该 Picture 形状本身。
    镜像 pptxgen._full_bleed_blob 的判定（2% 位置容差、≥94% 尺寸），只是返回形状而非 blob——供就地换图。
    递归进组合形状；任何单个 shape 异常都跳过、绝不连累整页。没有满幅图（纯排版页 / 渐变兜底页）返回 None。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    tx, ty = W * 0.02, H * 0.02  # 允许 2% 位置误差（与 _full_bleed_blob 同口径）
    for sh in shapes:
        try:
            if sh.shape_type == MSO_SHAPE_TYPE.GROUP:
                found = _find_full_bleed_pic(sh.shapes, W, H)
                if found is not None:
                    return found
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
            return sh
    return None


def _reembed_cover(slide, pic, new_bytes):
    """把满幅背景图 pic 就地换成 new_bytes：保留 <p:pic>（位置/尺寸/层级不动），只把 blip 指向新图片部件、按新图长宽比重算 cover 裁切。
    成功返回 True；坏图 / 无 blip / 挂新部件失败一律返回 False（该页背景保持原样、绝不糊坏——§5d 一处坏不连累整份）。"""
    from pptx.oxml.ns import qn
    iw, ih = _img_wh(new_bytes)
    if iw <= 0 or ih <= 0:
        return False
    try:
        blip_fill = pic._element.find(qn("p:blipFill"))
        blip = blip_fill.find(qn("a:blip")) if blip_fill is not None else None
        if blip is None:
            return False
        # 把新图作为幻灯片的一个图片部件挂上（python-pptx 按图内容去重，返回新关系 rId），再把 blip 指过去。
        _image_part, rId = slide.part.get_or_add_image_part(io.BytesIO(bytes(new_bytes)))
        blip.set(qn("r:embed"), rId)
    except Exception:  # noqa: BLE001
        return False
    # 按新图长宽比重算 cover 裁切（与 place_cover_picture 同式）：先清零旧裁切，再按需裁一对边。
    try:
        w, h = int(pic.width), int(pic.height)
        pic.crop_left = pic.crop_right = pic.crop_top = pic.crop_bottom = 0.0
        if w > 0 and h > 0:
            src_ar, dst_ar = iw / ih, w / h
            if src_ar > dst_ar:      # 源更宽 → 裁左右
                c = (1 - dst_ar / src_ar) / 2
                pic.crop_left = pic.crop_right = c
            elif src_ar < dst_ar:    # 源更高 → 裁上下
                c = (1 - src_ar / dst_ar) / 2
                pic.crop_top = pic.crop_bottom = c
    except Exception:  # noqa: BLE001
        pass  # 裁切算不出就保持满贴（0 裁切）——背景已换成新图，绝不因裁切失败回退
    return True


def swap_backgrounds_inplace(pptx_bytes, swaps):
    """在成品 .pptx 上就地换若干页的满幅背景图，返回 (新字节, 换成功的页号列表)。
    swaps = [{"page": 幻灯片下标(0基), "image": bytes}, …]。
    只动被选页的满幅背景图（换图不换框），其余所有形状逐字节不动；某页无满幅图 / 坏图 / 越界一律跳过（不报错、不动那页）。
    缺 python-pptx 抛 ImportError 由调用方降级。"""
    from pptx import Presentation
    prs = Presentation(io.BytesIO(bytes(pptx_bytes)))
    try:
        W, H = int(prs.slide_width), int(prs.slide_height)
    except Exception:  # noqa: BLE001
        from .pptxgen import SLIDE_W, SLIDE_H
        W, H = SLIDE_W, SLIDE_H
    slides = list(prs.slides)
    done = []
    for sw in swaps or []:
        try:
            page = int(sw.get("page"))
            img = sw.get("image")
        except Exception:  # noqa: BLE001
            continue
        if not img or page < 0 or page >= len(slides):
            continue
        try:
            pic = _find_full_bleed_pic(slides[page].shapes, W, H)
        except Exception:  # noqa: BLE001
            pic = None
        if pic is None:
            continue
        if _reembed_cover(slides[page], pic, img):
            done.append(page)
    out = io.BytesIO()
    prs.save(out)
    return out.getvalue(), done
