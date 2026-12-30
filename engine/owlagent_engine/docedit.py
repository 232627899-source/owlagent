"""
docedit —— 对**已有** Office 文档做最小侵入的原地编辑（不重排版、不丢内容）。

当前能力：replace_docx_image —— 把 docx 里某张图（典型场景：LOGO）原地换成新图，其它成员
（正文 XML、其它图片、页眉页脚、关系、样式）逐字节保留。

为什么不"重新生成"：前端 mammoth.extractRawText 抽文字会丢掉图片与排版；"替换 LOGO"必须在
原文件上动刀、只改那一张图——否则就是把原文档毁掉重做（图全丢、内容大半丢，用户 2026-06-12 实测到）。

图片定位：传 target 指定 word/media/xxx；不传则按"与新图宽高比最接近"自动挑一张（弱启发，后续可接视觉模型精确识别）。
新图重编码：有 PIL 就把新图**等比贴合**目标图原始像素尺寸（居中、PNG 透明/JPEG 白底，避免 Word 里变形），
并存成目标图同格式；无 PIL 则原字节直接替换（仅同格式可靠，靠 Word 自适应缩放到原显示框）。纯 zipfile + 可选 PIL。
"""

import io
import struct
import zipfile


def _img_size(b: bytes):
    """纯标准库读 PNG/JPEG 像素宽高；失败回 None。"""
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        try:
            return struct.unpack(">II", b[16:24])
        except Exception:
            return None
    if b[:2] == b"\xff\xd8":  # JPEG
        i, n = 2, len(b)
        while i + 9 < n:
            if b[i] != 0xFF:
                i += 1
                continue
            m = b[i + 1]
            if m in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB):
                try:
                    h, w = struct.unpack(">HH", b[i + 5 : i + 9])
                    return (w, h)
                except Exception:
                    return None
            try:
                seg = struct.unpack(">H", b[i + 2 : i + 4])[0]
            except Exception:
                return None
            i += 2 + seg
    return None


def _ext_of(member: str) -> str:
    return member.rsplit(".", 1)[-1].lower() if "." in member else ""


def _refit(new_bytes: bytes, tw, th, target_ext: str):
    """有 PIL：把新图等比缩放居中贴进 (tw,th)，存成目标格式；无 PIL 或失败→返回 None（调用方回退原字节）。"""
    try:
        from PIL import Image
    except Exception:
        return None
    try:
        im = Image.open(io.BytesIO(new_bytes))
        is_jpeg = target_ext in ("jpg", "jpeg")
        if tw and th and tw > 0 and th > 0:
            src = im.convert("RGBA")
            ratio = min(tw / src.width, th / src.height)
            nw, nh = max(1, int(src.width * ratio)), max(1, int(src.height * ratio))
            src = src.resize((nw, nh))
            if is_jpeg:
                canvas = Image.new("RGB", (tw, th), (255, 255, 255))
                canvas.paste(src, ((tw - nw) // 2, (th - nh) // 2), src)
                out = io.BytesIO()
                canvas.save(out, "JPEG", quality=92)
                return out.getvalue()
            canvas = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
            canvas.paste(src, ((tw - nw) // 2, (th - nh) // 2), src)
            out = io.BytesIO()
            canvas.save(out, "PNG")
            return out.getvalue()
        # 没拿到目标尺寸：仅做格式归一
        out = io.BytesIO()
        if is_jpeg:
            im.convert("RGB").save(out, "JPEG", quality=92)
        else:
            im.save(out, "PNG")
        return out.getvalue()
    except Exception:
        return None


def replace_docx_image(docx_bytes: bytes, new_image_bytes: bytes, target=None) -> dict:
    """
    原地替换 docx 里的一张图。返回 {ok, member, docx(bytes)} 或 {ok:False, error}。
    target：word/media/imageN.ext 或 imageN.ext；缺省按与新图宽高比最接近自动挑。
    """
    try:
        zin = zipfile.ZipFile(io.BytesIO(docx_bytes), "r")
    except Exception as e:
        return {"ok": False, "error": f"打不开 docx（可能不是有效 Word 文件）：{e}"}
    names = zin.namelist()
    media = [n for n in names if n.startswith("word/media/")]
    if not media:
        return {"ok": False, "error": "文档里没有可替换的图片（word/media 为空）"}

    # 选目标成员
    chosen = None
    if target:
        if target in names:
            chosen = target
        elif ("word/media/" + target) in names:
            chosen = "word/media/" + target
    if chosen is None:
        ns = _img_size(new_image_bytes)
        nr = (ns[0] / ns[1]) if ns and ns[1] else 1.0
        best = None
        for n in media:
            s = _img_size(zin.read(n))
            if not s or not s[1]:
                continue
            d = abs((s[0] / s[1]) - nr)
            if best is None or d < best[0]:
                best = (d, n)
        chosen = best[1] if best else media[0]

    tw_th = _img_size(zin.read(chosen)) or (None, None)
    tw, th = tw_th
    out_bytes = _refit(new_image_bytes, tw, th, _ext_of(chosen)) or new_image_bytes

    # 重建 zip：除目标成员外逐字节复制（保留压缩属性/时间戳），目标成员写新图字节。
    buf = io.BytesIO()
    zout = zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED)
    try:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == chosen:
                data = out_bytes
            zout.writestr(item, data)
    finally:
        zout.close()
        zin.close()
    return {"ok": True, "member": chosen, "docx": buf.getvalue()}
