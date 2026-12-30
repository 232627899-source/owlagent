# -*- coding: utf-8 -*-
"""抠图工具族（2026-09-22 从 tools.py 等价拆出）。

cutout_image（本对话第 N 张图抠成透明背景 PNG 发回，含透明占比自检）、cutout_batch（整个文件夹逐张抠、逐张容错）。
抠图内核 _maybe_cutout_sprite 与「本对话图片池」_CONV_IMAGES / _VIDEO_SOURCE 都留在 tools.py（测试会整体重绑
tools._CONV_IMAGES），族内一律 `_t.NAME` 运行期取。

★ 为什么拆：tools.py 是热点文件、有封顶棘轮门禁；这两只工具自成一族、不改 tools 的状态。
★ 访问面不变：tools.py 用 `from .cutouttools import (...)  # noqa: F401` 原样再导出，TOOLS 登记表与测试一字不用改；
  源码族门禁按再导出闭包把本文件并进 engineTools 族。
"""
from . import fsafety, platforminfo
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）

# 抠图是本机算的、不联网不花钱，但「先看看会处理哪几张、写到哪、会不会盖掉已有的」照样有用（2026-09-27 云端自检 F-12：
#   五件花钱的媒体工具都能试运行，唯独抠图没有这个口子）。不进 PAID_DRY_RUN_TOOLS——那一组还会触发「要花钱的先问一句」。
LOCAL_DRY_RUN_TOOLS = ("cutout_image", "cutout_batch")
_DIR_EXAMPLE = platforminfo.pick("C:\\...\\项目\\assets", "/Users/.../项目/assets", "/home/.../项目/assets")
_IMG_EXT = (".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff")


def _batch_images(folder):
    """批量抠图要处理的图：扩展名是图片的，加上扩展名不对、按文件头看其实是 PNG / JPG / WEBP 的（2026-09-27 本机自检 F-16：
    「扩展名错的图.txt」读文件认得出是 PNG，批量抠图却数不进去）；扩展名是图片、内容其实是文字 / 文档的不算（2026-09-28 本机自检 F-11：
    试运行把纯文本的「假装是图片.jpg」也数成图，真做时才失败）。回 (全部要处理的, 其中按文件头认出的, 扩展名是图片其实不是的)，与读文件同一个认法。"""
    from .fileread import _REAL_KIND_CN, _sniff_real_ext

    imgs, sniffed, fakes = [], [], []
    for f in sorted(folder.iterdir()):
        if not f.is_file() or f.parent.name == "抠图":
            continue
        real = _sniff_real_ext(f, f.suffix.lower().lstrip("."))
        if f.suffix.lower() in _IMG_EXT:
            if real and real not in ("png", "jpg", "gif", "webp"):
                fakes.append("%s（其实是%s）" % (f.name, _REAL_KIND_CN.get(real, real)))
            else:
                imgs.append(f)
        elif real in ("png", "jpg", "webp", "tiff"):
            imgs.append(f)
            sniffed.append(f.name)
    return imgs, sniffed, fakes


def cutout_dry_run(name, args):
    """抠图试运行：只核对要处理哪几张、结果写到哪、会不会盖掉已有的；不抠、不建文件夹、不写任何文件。"""
    head = "【试运行·抠图】只在本机核对了要处理哪几张，没抠、没写任何文件（抠图在本机算，不联网、不花钱）。"
    if name == "cutout_batch":
        d = (args.get("dir") or args.get("path") or args.get("folder") or "").strip()
        if not d:
            return head + f"\n还缺要批量抠图的文件夹（如 {_DIR_EXAMPLE}）。"
        try:
            full = fsafety.resolve_for_read(d)
        except fsafety.SafetyError as e:
            return head + "\n" + str(e)
        if not full.is_dir():
            return head + f"\n没找到这个文件夹：{d}"
        _files, sniffed, fakes = _batch_images(full)
        imgs = [f.name for f in _files]
        if not imgs:
            return head + "\n这个文件夹里没有图片，不用抠（真做也不会建「抠图」子夹）。"
        out_dir = full / "抠图"
        clash = [f.name for f in _files if (out_dir / (f.stem + "-抠图.png")).exists()]
        return (head + f"\n真做时：「{full}」里的 {len(imgs)} 张图片逐张抠" + (f"（{'、'.join(imgs[:5])}{'…' if len(imgs) > 5 else ''}）" if imgs else "")
                + (f"——其中 {len(sniffed)} 个扩展名不对、按文件头看其实是图片（{'、'.join(sniffed[:3])}），一并处理" if sniffed else "")
                + f"，结果存进「{out_dir}」（原名加「-抠图」尾）" + (f"；其中 {len(clash)} 张以前抠过，会被这次的结果盖掉" if clash else "") + "。"
                + (f"另有 {len(fakes)} 个扩展名是图片、内容其实不是（{'、'.join(fakes[:3])}），不处理。" if fakes else ""))
    if str(args.get("image_path") or "").strip():  # 本机上的图（F-12）：与真调同一处核对
        from .mediatools import _image_at

        img, why = _image_at(args.get("image_path"), max_bytes=None, load=False)
        return head + ("\n" + why if not img else "\n真做时：把「%s」抠成透明背景 PNG 发回（抠得松紧：%s，-2 最松～2 最紧）。" % (img["path"], args.get("tight") or 0))
    try:
        idx = max(1, int(args.get("index") or 1))
    except (TypeError, ValueError):
        idx = 1
    n = len(_t._CONV_IMAGES or [])
    if n and idx > n:
        return head + f"\n本对话一共只有 {n} 张图——没有第 {idx} 张（从最新往前数）。"
    if not n and not (isinstance(_t._VIDEO_SOURCE, dict) and _t._VIDEO_SOURCE.get("b64")):
        return head + "\n这条对话里还没有可抠的图——先发一张图片（或刚生成一张）再说「抠图」。"
    which = f"本对话从最新往前数第 {idx} 张图" if n else "刚发来 / 刚生成的那张图"
    return head + f"\n真做时：把{which}抠成透明背景 PNG 发回（抠得松紧：{args.get('tight') or 0}，-2 最松～2 最紧）。"


def tool_cutout_batch(args):
    """批量抠图（用户 2026-08-02「把 assets 里的立绘都抠一遍」）：dir=文件夹 → 里面所有图片逐张抠成
    透明背景、存进 <dir>/抠图/ 子夹（原名加「-抠图」尾）。逐张容错（某张失败不连累整批），如实报成败数。"""
    d = (args.get("dir") or args.get("path") or args.get("folder") or "").strip()
    if not d:
        return f"请给要批量抠图的文件夹（如 {_DIR_EXAMPLE}）。"
    try:
        full = fsafety.resolve_for_read(d)
    except fsafety.SafetyError as e:
        return str(e)
    if not full.is_dir():
        return f"没找到这个文件夹：{d}"
    import base64 as _b64

    try:  # 结果要写进去：按「写」的规矩核（系统目录 / 产品自身 / 密钥类照拦），不只按读放行
        out_dir = fsafety.resolve_in_root(str(full / "抠图"))
    except fsafety.SafetyError as e:
        return str(e)
    _files, _sniffed, _fakes = _batch_images(full)  # 扩展名不对、按文件头是图片的也算；扩展名是图片其实不是的不算（与试运行同一处）
    if not _files:  # 空夹短路（F-07）：不建空的「抠图」子夹、不空跑
        return "这个文件夹里没有图片，不用抠。"
    out_dir.mkdir(exist_ok=True)
    done, failed, skipped = [], [], []
    for f in _files:
        try:
            b64 = _b64.b64encode(f.read_bytes()).decode()
            nb, did = _t._maybe_cutout_sprite(b64, "image", force=True)
            if not did:
                skipped.append(f.name)
                continue
            (out_dir / (f.stem + "-抠图.png")).write_bytes(_b64.b64decode(nb))
            done.append(f.name)
        except Exception:  # noqa: BLE001 单张失败不连累整批
            failed.append(f.name)
    if not done and not skipped:
        return f"「{d}」里没有可抠的图片（{len(failed)} 张失败）。"
    evs = []
    for name in done[:8]:
        fp = out_dir / (name.rsplit(".", 1)[0] + "-抠图.png")
        try:
            evs.append({"name": fp.stem, "mime": "image/png", "ext": "png", "b64": _b64.b64encode(fp.read_bytes()).decode()})
        except Exception:  # noqa: BLE001
            pass
    text = (f"批量抠图完成：成功 {len(done)} 张" + (f"、跳过 {len(skipped)} 张（抠不出/不适合）" if skipped else "")
            + (f"、失败 {len(failed)} 张" if failed else "") + f"，都在「{out_dir}」。"
            + (f"（其中 {len(_sniffed)} 个扩展名不对、按文件头认出是图片：{'、'.join(_sniffed[:3])}，一并处理了）" if _sniffed else "")
            + (f"（另有 {len(_fakes)} 个扩展名是图片、内容其实不是：{'、'.join(_fakes[:3])}，没处理）" if _fakes else ""))
    return {"text": text, "side": {"files": evs} if evs else {}}


def tool_cutout_image(args):
    """用户级抠图（用户 2026-08-01 明令「对话窗口发图说抠图就抠好发回」）：
    取本对话最近一张图（用户刚上传的 / 刚生成的，payload.sourceImage）→ 抠成透明背景 PNG → 文件卡发回。
    用户点名要抠＝force（跳过立绘形态守卫）；抠完若透明占比 >85%（多半没抠对/图太复杂）→ 如实说明并附原图。"""
    # 指定第几张（用户 2026-08-02「不一定是对话最近一张图」）：index=1 最近一张、2 倒数第二张…
    try:
        idx = int(args.get("index") or 1)
    except (TypeError, ValueError):
        idx = 1
    idx = max(1, idx)
    src = None
    if str(args.get("image_path") or "").strip():  # 本机上的图（F-12）：给了就抠它，不看 index；抠图在本机算，不设大小上限
        from .mediatools import _image_at

        src, why = _image_at(args.get("image_path"), max_bytes=None)
        if not src:
            return why
    elif _t._CONV_IMAGES:
        if idx <= len(_t._CONV_IMAGES):
            src = _t._CONV_IMAGES[-idx]
        else:
            return f"本对话一共只有 {len(_t._CONV_IMAGES)} 张图——没有第 {idx} 张（从最新往前数）。"
    if not (isinstance(src, dict) and src.get("b64")):
        src = _t._VIDEO_SOURCE
    if not (isinstance(src, dict) and src.get("b64")):
        return "没找到要抠的图——请先发一张图片（或刚生成一张）再说「抠图」；要抠之前的图说「抠第 2 张」或在图片上右键点「✂️ 抠图」。"
    try:
        tight = int(args.get("tight") or 0)
    except (TypeError, ValueError):
        tight = 0
    tight = max(-2, min(2, tight))
    out_b64, did = _t._maybe_cutout_sprite(src["b64"], "image", force=True, tight=tight)
    if not did:
        return "这张图没能抠成（格式/内容不支持）。可以换张主体清晰的图再试。"
    # 透明占比估算：>85% 透明多半抠坏了（主体被误抠）→ 如实告知
    try:
        import base64 as _b64
        import io as _io

        from PIL import Image

        im = Image.open(_io.BytesIO(_b64.b64decode(out_b64))).convert("RGBA")
        px = im.load()
        step = max(1, min(im.size) // 64)
        tot = op = 0
        for y in range(0, im.size[1], step):
            for x in range(0, im.size[0], step):
                tot += 1
                if px[x, y][3] == 0:
                    op += 1
        transparency = op / tot if tot else 0
    except Exception:  # noqa: BLE001
        transparency = 0
    _stem = src["name"].rsplit(".", 1)[0] if src.get("from") == "file" else ""
    ev = {"name": (_stem + "-抠图") if _stem else "抠图-透明背景", "mime": "image/png", "ext": "png", "b64": out_b64}
    _nm = "「%s」" % src["name"] if _stem else ""  # 本机上的图：回执带上是哪张
    note = _nm + "抠好了（透明背景 PNG，下载即用）。" + (f"（已按{'紧' if tight > 0 else '松'}一点重抠）" if tight else "")
    if transparency > 0.85:
        note = _nm + "抠出来了，但这张图背景比较复杂、抠除区域很大，效果可能不理想——已尽量抠好；不理想的话建议换主体更清晰的图。"
    return {"text": note, "side": {"file": ev}}
