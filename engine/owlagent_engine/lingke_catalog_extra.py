# -*- coding: utf-8 -*-
"""灵刻 / lingke 媒体模型「功能与参数」补充目录（手工维护·2026-09-23 起）。

主目录 lingke_catalog.py 由生成工具从《大模型调用平台开放API文档整理》docx 自动生成、**请勿手改**；
那份文档之后平台新上的模型，用户发来新文档（截图也算）就先补在这里——
  · 主目录里已有的模型以主目录为准（这里的同名条目不生效）；
  · 生成工具下次重跑只重写主目录，冲不掉这里。
数据形状与 lingke_catalog.MEDIA_CATALOG 逐字段一致（前端「功能备注 + 参数配置表单」直接可用，引擎 _build_params 同一套规则）。

★TT Image 2.5 的默认值只标在「图片比例」的自适应上：其余几项不标默认＝用户没在面板里选就不下发、走平台默认——
  尤其「背景」绝不标默认不透明：标了就会每次都带上 opaque，用户要透明底时反被压成不透明。

2026-09-23 · TT Image 2.5（tt-image-2.5 系·OpenAI 官转）——用户发来的中转站 API 文档截图：
  媒体协议 POST /v1/media/generate 的 params：images（1~16 张参考图，公网直链或 data URL；单张 ≤10MB、合计 ≤30MB；
  部分线路最多 8 张、超出平台自动改派）、aspect_ratio（14 种）、resolution（auto/1K/2K/4K）、quality（auto~max 六档）、
  background（opaque/transparent/auto·透明底自动 png）、version（flare 标准版 / sunburst 增强版·model 自带版本时可省）、
  size（自定义宽x高：16 的倍数、总像素 655360~8294400、最长边 ≤3840，优先于比例 + 分辨率）。
  2026-12 的在线文档收录了更多型号，见 lingke_current.py。
"""
import copy
from collections import OrderedDict


def _opt(label, value, default=False):
    o = OrderedDict([("label", label), ("value", value)])
    if default:
        o["is_default"] = True
    return o


def _tt_image_25_params(with_version):
    ps = [
        OrderedDict([("name", "images"), ("label", "参考图片"), ("type", "upload"), ("required", False),
                     ("description", "上传 1–16 张参考图用于图生图（多图融合或局部编辑）；不传即为纯文生图。参考图按输入 token 计费；"
                                     "单张 ≤10MB、合计 ≤30MB；部分线路最多 8 张，超出时平台自动改派其它线路。")]),
        OrderedDict([("name", "aspect_ratio"), ("label", "图片比例"), ("type", "enum"), ("required", False),
                     ("options", [_opt("自适应", "auto", True), _opt("1:1 正方形", "1:1"), _opt("16:9 横屏", "16:9"),
                                  _opt("9:16 竖屏", "9:16"), _opt("4:3 横版", "4:3"), _opt("3:4 竖版", "3:4"),
                                  _opt("3:2 横版", "3:2"), _opt("2:3 竖版", "2:3"), _opt("5:4 横版", "5:4"),
                                  _opt("4:5 竖版", "4:5"), _opt("2:1 宽横幅", "2:1"), _opt("1:2 长竖幅", "1:2"),
                                  _opt("21:9 超宽屏", "21:9"), _opt("9:21 超长竖屏", "9:21")]),
                     ("description", "图片宽高比例；自适应＝按提示词自动决定。填了自定义尺寸时以尺寸为准。")]),
        OrderedDict([("name", "resolution"), ("label", "分辨率"), ("type", "enum"), ("required", False),
                     ("options", [_opt("自适应", "auto"), _opt("1K（约 100 万像素）", "1K"), _opt("2K（约 400 万像素）", "2K"),
                                  _opt("4K（约 830 万像素·最长边 3840）", "4K")]),
                     ("description", "配合图片比例使用；比例为自适应时不生效。越高越清晰，也越耗 token、出图越慢。不选＝平台默认。")]),
        OrderedDict([("name", "quality"), ("label", "画质"), ("type", "enum"), ("required", False),
                     ("options", [_opt("自适应", "auto"), _opt("低", "low"), _opt("中", "medium"), _opt("高", "high"),
                                  _opt("超高", "xhigh"), _opt("极致", "max")]),
                     ("description", "画质档位：越高越精细、越耗 token。不选＝平台默认（自适应）。")]),
        OrderedDict([("name", "background"), ("label", "背景"), ("type", "enum"), ("required", False),
                     ("options", [_opt("不透明", "opaque"), _opt("透明", "transparent"), _opt("自动", "auto")]),
                     ("description", "透明底会自动以 PNG 输出。不选＝平台默认（不透明）；对话里说「透明背景」时系统会自动要透明底。")]),
    ]
    if with_version:
        ps.append(OrderedDict([("name", "version"), ("label", "版本"), ("type", "enum"), ("required", False),
                               ("options", [_opt("标准版（快、性价比高）", "flare"), _opt("增强版（细节更足）", "sunburst")]),
                               ("description", "不选＝标准版；增强版细节更足、按实际消耗的 token 结算。")]))
    ps.append(OrderedDict([("name", "size"), ("label", "自定义尺寸"), ("type", "string"), ("required", False),
                           ("description", "可选，如 1536x864：宽高都是 16 的倍数、总像素 655360～8294400、最长边 ≤3840；"
                                           "填了就优先于图片比例与分辨率。")]))
    return ps


_TT25_HINT = "描述画面主体、场景、风格与文字排版；做产品主图时把产品实拍作参考图一并交给它（最多 16 张），产品外形才对得上。"

EXTRA_CATALOG = OrderedDict([
    ("tt-image-2.5-token", OrderedDict([
        ("display_name", "TT Image 2.5 官转"),
        ("description", "OpenAI 官方直连通道，按 token 精准计费、多退少补；文生图与多图参考编辑兼备，最高 4K、画质可调、支持透明底。"
                        "默认标准版，可在「版本」里切增强版。"),
        ("tags", ["文生图", "图生图", "4k", "透明底"]),
        ("input_hint", _TT25_HINT),
        ("params", _tt_image_25_params(with_version=True)),
    ])),
    ("tt-image-2.5-flare-token", OrderedDict([
        ("display_name", "TT Image 2.5 官转·标准版"),
        ("description", "TT Image 2.5 标准版：出图快、性价比高；按 token 计费，文生图与多图参考编辑兼备，最高 4K、支持透明底。"),
        ("tags", ["文生图", "图生图", "4k", "透明底"]),
        ("input_hint", _TT25_HINT),
        ("params", _tt_image_25_params(with_version=False)),
    ])),
    ("tt-image-2.5-sunburst-token", OrderedDict([
        ("display_name", "TT Image 2.5 官转·增强版"),
        ("description", "TT Image 2.5 增强版：细节更足，按实际消耗的 token 结算；文生图与多图参考编辑兼备，最高 4K、支持透明底。"),
        ("tags", ["文生图", "图生图", "4k", "透明底"]),
        ("input_hint", _TT25_HINT),
        ("params", _tt_image_25_params(with_version=False)),
    ])),
])


def schema_for(model):
    """补充目录里某模型的完整功能与参数定义；不在表中 → None。返回深拷贝。"""
    e = EXTRA_CATALOG.get(model)
    if not e:
        return None
    return {
        "name": model,
        "display_name": e.get("display_name", ""),
        "description": e.get("description", ""),
        "tags": list(e.get("tags", [])),
        "input_hint": e.get("input_hint", ""),
        "params": copy.deepcopy(e.get("params", [])),
    }


def params_for(model):
    """补充目录里某模型的参数列表；不在表中 → None。返回深拷贝。"""
    e = EXTRA_CATALOG.get(model)
    if not e:
        return None
    return copy.deepcopy(e.get("params", []))
