# -*- coding: utf-8 -*-
"""图像子命令族（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
image（设计类只保留原始需求与简短 LOGO 避让）/ image_edit（画布标注改图·重绘回填·绝不退化文生图）。
★ mock 缝：generate_image/edit_image 经 cli 命名空间惰性转调（函数内 import·避开 -m 子进程环形双执行），
  测试补丁钉 cli.generate_image / cli.edit_image 的既有契约一字不变。
build_parser 分发表与既有测试（直引 cli.cmd_image*）全部零改动——cli.py 在 def main 前原样再导出。
"""
import argparse  # noqa: F401
import base64
import json
import sys
import urllib.error
import urllib.parse

from .net import consuming_http_error
from .cli_studio import _emit  # 事件输出同一处


def _cli_generate_image(*args, **kwargs):
    """生图经 cli 运行期转调（mock 缝穿透）——惰性导入避开环形。"""
    from . import cli as _cli

    return _cli.generate_image(*args, **kwargs)


def _cli_edit_image(*args, **kwargs):
    """改图经 cli 运行期转调（mock 缝穿透）——同上。"""
    from . import cli as _cli

    return _cli.edit_image(*args, **kwargs)


def cmd_image(_args: argparse.Namespace) -> None:
    """生图：从 stdin 读 JSON 请求，输出一条 {type:image, images:[...]} 后 done。

    品牌风格（模块 E·§7.3「出图」）：后端把 brandStyle 随 payload 下发（旧版/未配则 None ＝零回归）。
    设计类提示词保留原文与简短 LOGO 避让；品牌启用时把标准 LOGO 原图交给模型作风格参考，并在出图后合成正式 LOGO。
    品牌关闭时不发送 LOGO 参考图；来源水印若开则独立叠加（与品牌主题无关）。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return

    base_url = req.get("baseURL")
    model = req.get("model")
    prompt = req.get("prompt")
    if not base_url or not model or not prompt:
        _emit({"type": "error", "error": "缺少 baseURL / model / prompt"})
        return

    # ★生图默认规范（用户 2026-08-29·与 tool_make_image 同口径）：请求没给尺寸 → 按画面内容自动定横竖
    #   （方图内容 1:1 / 竖版内容 9:16 / 其余默认横版 16:9·不再默认方图）；没给风格 → 苹果实拍质感+中国人面孔。
    from .mediatools import _default_image_ratio, _default_image_style_clauses
    _req_size = (req.get("size") or "").strip()
    size = _req_size or _default_image_ratio(prompt)
    # （2026-08-30 编码排查期的 [image-size] stderr 诊断已退役——排查完成后每次自动定横竖都往后端日志刷一条
    #   WARN，纯噪声；真机日志审计发现后删除。再要排查按 env 开关临时加，不留常驻。）
    api_key = req.get("apiKey")

    # —— 品牌装配：品牌开启时 LOGO 原图作风格参考，出图后再合成正式 LOGO；品牌关闭不发送参考图 ——
    from . import brandstyle as _bs
    _bs.set_brand_style(req.get("brandStyle"))
    _direct_design = _bs.is_design_image(prompt)
    _use_brand_logo = _bs.enabled() and _direct_design and _bs.has_logo()
    gen_prompt = prompt
    if not _direct_design:
        gen_prompt += _default_image_style_clauses(prompt, "")
    _refs = []
    if _use_brand_logo:
        from .image import _sniff_mime
        _logo_b64 = base64.b64encode(_bs.logo_bytes()).decode("ascii")
        _refs.append("data:%s;base64,%s" % (_sniff_mime(_logo_b64), _logo_b64))
        gen_prompt += _bs.logo_style_reference_clause()
    gen_prompt += _bs.logo_safe_area_clause(prompt, model)

    images = None
    last_err = "生图失败"
    if True:
        # gpt-image-1 需组织验证，不少派生的 key 没有权限——
        # 这类“模型不可用/需验证”的错误自动回退到更普遍可用的 dall-e-3。
        models_to_try = [model]
        if model.startswith("gpt-image") and not _refs and "dall-e-3" not in models_to_try:
            models_to_try.append("dall-e-3")
        # 全面参数（用户 2026-07-03）：中转站多模态把「所有功能」都配进去时，userParams 随请求下发；
        # 只把用户为**所选模型**配的参数带进去，dall-e-3 兜底是另一个型号/另一套 schema，绝不硬塞（与 tool_make_image 同口径）。
        _uparams = req.get("userParams") if isinstance(req.get("userParams"), dict) else None
        for m in models_to_try:
            try:
                imgs = _cli_generate_image(base_url, api_key, m, gen_prompt, size,
                                      user_params=(_uparams if m == model else None),
                                      **({"reference_images": _refs} if _refs else {}))
                if imgs:
                    images = imgs
                    break
                last_err = "未生成任何图片"
            except urllib.error.HTTPError as e:
                with consuming_http_error(e):
                    body = e.read().decode("utf-8", "replace")
                last_err = f"HTTP {e.code}: {body[:300]}"
                # 仅“模型不可用/需验证”这类错误才继续回退；密钥错误(401)等无意义重试，直接停。
                if e.code not in (400, 403, 404):
                    break
            except Exception as e:  # noqa: BLE001
                last_err = str(e)
                break

    if not images:
        _emit({"type": "error", "error": last_err})
        return

    # —— 出图后处理：贴标准 LOGO（左上、不变形）+ 来源水印（§7.5，浅色半透明） ——
    _wm = _bs.watermark()
    if _use_brand_logo or _wm:
        from . import tools as _t
        for im in images:
            if not (isinstance(im, dict) and im.get("b64")):
                continue
            b = im["b64"]
            if _use_brand_logo:
                nb = _t._composite_logo_b64(b, _bs.logo_bytes())
                if nb and nb != b:
                    b = nb
            if _wm:
                nb = _t._composite_watermark_b64(b, _wm)
                if nb and nb != b:
                    b = nb
            if b != im["b64"]:
                from .image import _sniff_mime

                im["b64"], im["mime"] = b, _sniff_mime(b)  # 带透明底的合成完是 PNG（2026-09-19），其余照旧 JPEG

    # 真实品牌标准 LOGO 已自动合成时如实声明。
    if _direct_design and _use_brand_logo:
        _emit({"type": "status", "text": _bs.declaration()})
    _emit({"type": "image", "images": images})
    _emit({"type": "done"})


def cmd_image_edit(_args: argparse.Namespace) -> None:
    """按标注/参考图改图：从 stdin 读 JSON，输出一条 {type:image, images:[...]} 后 done。
    输入：{type?, baseURL, model, apiKey?, prompt, image:{b64,mime}, size?}。
    铁律：改图失败**绝不退化成文生图**（那会丢掉原图、违背"改这张图"本意），直接如实报错。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return

    base_url = req.get("baseURL")
    model = req.get("model")
    prompt = req.get("prompt")
    image = req.get("image") if isinstance(req.get("image"), dict) else {}
    img_b64 = image.get("b64")
    img_mime = image.get("mime") or "image/png"
    if not base_url or not model or not prompt:
        _emit({"type": "error", "error": "缺少 baseURL / model / prompt"})
        return
    if not img_b64:
        _emit({"type": "error", "error": "缺少要修改的原图"})
        return

    size = req.get("size") or ""
    api_key = req.get("apiKey")

    from . import brandstyle as _bs
    _bs.set_brand_style(req.get("brandStyle"))
    edit_prompt = prompt + _bs.logo_safe_area_clause(prompt, model)

    # 用户 2026-06-25：不论用户选的是哪种生图模型，都提交给它去改，不再因通道类型预先拒绝。
    #  · OpenAI 兼容 / 火山方舟：走 images 接口改图（/images/edits 或火山方舟图生图）。
    # 铁律不变：拿不到改后图就如实报错，绝不凭空文生图冒充。
    try:
        images = _cli_edit_image(base_url, api_key, model, edit_prompt, img_b64, img_mime, size,
                                 **({"user_params": req["userParams"]} if req.get("userParams") else {}))
    except urllib.error.HTTPError as e:
        with consuming_http_error(e):
            body = e.read().decode("utf-8", "replace")
        _emit({"type": "error", "error": f"HTTP {e.code}: {body[:300]}"})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": str(e)})
        return

    if not images:
        _emit({"type": "error", "error": "改图没成功（没拿到图片），稍后再试一次"})
        return
    # 来源水印（§7.5）：独立开关、默认关；开了就在改后图上叠一行浅色半透明文字（与品牌主题相互独立）。
    _wm = _bs.watermark()
    if _wm:
        from . import tools as _twm
        for _im in images:
            if isinstance(_im, dict) and _im.get("b64"):
                _nb = _twm._composite_watermark_b64(_im["b64"], _wm)
                if _nb and _nb != _im["b64"]:
                    from .image import _sniff_mime

                    _im["b64"], _im["mime"] = _nb, _sniff_mime(_nb)  # 同上：按实际字节标类型
    _emit({"type": "image", "images": images})
    _emit({"type": "done"})
