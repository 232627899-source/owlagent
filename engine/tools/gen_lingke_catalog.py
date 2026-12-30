# -*- coding: utf-8 -*-
"""从《大模型调用平台开放API文档整理.docx》生成 owlagent_engine/lingke_catalog.py。

为什么要这个工具：用户 2026-07-04 明令——灵刻平台 /v1/skills/models/{name} 需要登录后台
才能看到参数，导致「全部功能与参数配置」面板一直自动填不上；改为**照他提供的 API 文档离线填死**、
不再自动更新，后续有新配置文档由他手动发来更新。本工具就是「新文档 → 重新生成静态目录」的可复现管道，
勿手改生成物 lingke_catalog.py 的条目。

用法：
    python tools/gen_lingke_catalog.py "API 文档.docx"
    必须指定文档路径。输出位置按本脚本所在目录确定。

净室实现：只用标准库 zipfile / xml，零外部依赖。
"""
import argparse
import os
import re
import sys
import pprint
import zipfile
import xml.etree.ElementTree as ET
from collections import OrderedDict

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "owlagent_engine", "lingke_catalog.py")

MEDIA_TYPES = {"图片模型": "image", "视频模型": "video", "音频模型": "audio"}
SKIP_PARAM_NAMES = {"notify_url", "prompt"}


def text_of(el):
    return "".join(t.text or "" for t in el.iter(W + "t"))


def rows_of(tbl):
    out = []
    for r in tbl.findall(W + "tr"):
        out.append([text_of(tc).strip() for tc in r.findall(W + "tc")])
    return out


def parse_options(raw, default_val):
    """把「可选值/范围」单元格拆成 [{label,value,is_default?}]。token 以 '；' 分隔；
    'value（label）' → value 在 '（' 前、label 在括号内；无括号 token → value=label=token（比例 16:9 保留冒号）。"""
    raw = (raw or "").strip()
    if not raw:
        return []
    opts = []
    for tok in raw.split("；"):
        tok = tok.strip()
        if not tok:
            continue
        if "（" in tok:
            i = tok.index("（")
            value = tok[:i].strip()
            rest = tok[i + 1:]
            j = rest.find("）")
            label = (rest[:j] if j >= 0 else rest).strip()
        else:
            value = tok.strip()
            label = value
        if value == "":
            continue
        o = {"label": label or value, "value": value}
        if default_val and value == default_val:
            o["is_default"] = True
        opts.append(o)
    return opts


_NUM_RANGE = re.compile(r"(-?\d+(?:\.\d+)?)\s*[~～\-–至到]\s*(-?\d+(?:\.\d+)?)")


def parse_num_range(raw, desc):
    for src in (raw or "", desc or ""):
        m = _NUM_RANGE.search(src)
        if m:
            a, b = m.group(1), m.group(2)

            def num(s):
                f = float(s)
                return int(f) if f.is_integer() else f
            return num(a), num(b)
    return None, None


def parse_doc(doc_path):
    """解析 docx → OrderedDict{model_id: {display_name, description, tags, input_hint, category, params}}。"""
    with zipfile.ZipFile(doc_path) as z:
        root = ET.fromstring(z.read("word/document.xml").decode("utf-8", "replace"))
    body = root.find(W + "body")
    if body is None:
        raise ValueError("没有找到文档正文")
    children = list(body)

    catalog = OrderedDict()
    i = 0
    last_para = ""
    while i < len(children):
        el = children[i]
        if el.tag == W + "p":
            txt = text_of(el).strip()
            if txt:
                last_para = txt
            i += 1
            continue
        if el.tag != W + "tbl":
            i += 1
            continue
        rows = rows_of(el)
        if not rows:
            i += 1
            continue
        hdr = rows[0]
        if hdr[:2] == ["字段", "内容"]:
            fields = {r[0]: (r[1] if len(r) > 1 else "") for r in rows[1:] if r}
            mtype = fields.get("类型", "")
            model_id = fields.get("模型标识", "").strip()
            tags_raw = fields.get("标签", "")
            cat = MEDIA_TYPES.get(mtype)
            disp = last_para
            m = re.match(r"^(.*)（" + re.escape(model_id) + r"）\s*$", disp or "")
            if m:
                disp = m.group(1).strip()
            if cat and model_id:
                desc = ""
                input_hint = ""
                params = []
                j = i + 1
                while j < len(children):
                    e2 = children[j]
                    if e2.tag == W + "p":
                        t2 = text_of(e2).strip()
                        if t2:
                            if t2.startswith("输入提示："):
                                input_hint = t2[len("输入提示："):].strip()
                            elif not desc and not t2.startswith(("兼容", "请求", "cURL", "响应", "任务查询", "{")):
                                desc = t2
                        j += 1
                        continue
                    if e2.tag == W + "tbl":
                        r2 = rows_of(e2)
                        h2 = r2[0] if r2 else []
                        if h2[:3] == ["参数", "标签", "类型"]:
                            for pr in r2[1:]:
                                if len(pr) < 3:
                                    continue
                                pr = (pr + [""] * 7)[:7]
                                name, label, ptype, req, dft, pdesc, popts = pr
                                name = name.strip()
                                if not name or name in SKIP_PARAM_NAMES:
                                    continue
                                ptype_l = ptype.strip().lower()
                                item = {
                                    "name": name,
                                    "label": label.strip() or name,
                                    "type": ptype_l,
                                    "required": (req.strip() == "是"),
                                    "description": pdesc.strip(),
                                }
                                dft = dft.strip()
                                if dft:
                                    item["default"] = dft
                                opts = parse_options(popts, dft)
                                if opts:
                                    item["options"] = opts
                                if ptype_l in ("number", "integer", "float"):
                                    mn, mx = parse_num_range(popts, pdesc)
                                    if mn is not None:
                                        item["min"] = mn
                                    if mx is not None:
                                        item["max"] = mx
                                params.append(item)
                            break
                        j += 1
                        continue
                    j += 1
                catalog[model_id] = {
                    "display_name": disp or model_id,
                    "description": desc,
                    "tags": [t.strip() for t in re.split(r"[、,，]", tags_raw) if t.strip()],
                    "input_hint": input_hint,
                    "category": cat,
                    "params": params,
                }
            i += 1
            continue
        i += 1
    return catalog


def clean_param(p):
    """规整一条参数成最终形状：upload 类丢掉「可选值」（那是最大张数等，不是真选项）；
    键顺序固定，便于阅读与 diff。"""
    out = OrderedDict()
    out["name"] = p["name"]
    out["label"] = p.get("label") or p["name"]
    out["type"] = p["type"]
    out["required"] = bool(p.get("required"))
    if "default" in p:
        out["default"] = p["default"]
    if "min" in p:
        out["min"] = p["min"]
    if "max" in p:
        out["max"] = p["max"]
    if p.get("options") and p["type"] != "upload":
        opts = []
        for o in p["options"]:
            oo = OrderedDict([("label", o.get("label") or o.get("value")), ("value", o["value"])])
            if o.get("is_default"):
                oo["is_default"] = True
            opts.append(oo)
        out["options"] = opts
    if p.get("description"):
        out["description"] = p["description"]
    return out


def build_catalog(parsed):
    """把 parse_doc 的结果压成最终 MEDIA_CATALOG（去掉 category —— 归类由 relayCatalog.ts 唯一负责）。"""
    cat = OrderedDict()
    for mid, v in parsed.items():
        cat[mid] = OrderedDict([
            ("display_name", v["display_name"]),
            ("description", v["description"]),
            ("tags", list(v["tags"])),
            ("input_hint", v["input_hint"]),
            ("params", [clean_param(p) for p in v["params"]]),
        ])
    return cat


_HEADER = '''# -*- coding: utf-8 -*-
"""灵刻 / lingke 媒体大模型「功能与参数」静态目录 —— 用户手工维护的唯一事实源。

为什么是静态目录（而非实时向平台取）：用户 2026-07-04 明令——平台 /v1/skills/models/{{name}} 需要
登录后台才看得到参数，导致「全部功能与参数配置」面板一直自动填不上；故改为**照他提供的
《大模型调用平台开放API文档整理》离线填死**、不再自动更新；后续有新配置文档由他手动发来更新本表。

★本文件由 tools/gen_lingke_catalog.py 从那份 docx 自动生成，**请勿手改条目**——
新版 API 文档来了就重新跑一遍生成工具。共 {n} 个媒体模型（生图/视频/音频），
与 relayCatalog.ts / relay-catalog.ts 的 id 一一对应（归属分类由那两份负责，本表只管「有哪些可配参数」）。

数据形状（前端「功能备注 + 参数配置表单」直接可用）：
  MEDIA_CATALOG[model] = {{
    display_name, description, tags:[...], input_hint,
    params: [{{name,label,type,required,default?,min?,max?,options:[{{label,value,is_default?}}]?,description?}}]
  }}
  type 沿用文档原词：enum / bool / string / number / textarea / upload
  （引擎 lingke._norm_type 把 enum→select、bool→switch、string→textarea、integer/float→number；
   「有 options 即当下拉」的规则在引擎 _build_params 与前端 ModelManager.isSelectParam 两处一致）。
"""
import copy
from collections import OrderedDict

'''

_ACCESSORS = '''

def schema_for(model):
    """取某媒体模型的完整功能与参数定义（给面板 fetch_media_schema 用）；不在表中 → None。返回深拷贝，调用方可安全改。"""
    e = MEDIA_CATALOG.get(model)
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
    """取某媒体模型的参数列表（给生成 _build_params 用）；不在表中 → None。返回深拷贝。"""
    e = MEDIA_CATALOG.get(model)
    if not e:
        return None
    return copy.deepcopy(e.get("params", []))
'''


def emit(cat, out_path):
    body = pprint.pformat(cat, indent=1, width=118, sort_dicts=False)
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(_HEADER.format(n=len(cat)))
        f.write("MEDIA_CATALOG = " + body + "\n")
        f.write(_ACCESSORS)


def main(argv=None):
    parser = argparse.ArgumentParser(description="从指定的 DOCX 文档生成灵刻模型目录。")
    parser.add_argument("docx", help="包含媒体模型表格的 DOCX 文档路径")
    args = parser.parse_args(argv)
    if not os.path.isfile(args.docx):
        parser.error("请指定已存在的 DOCX 文件")
    try:
        parsed = parse_doc(args.docx)
    except (OSError, zipfile.BadZipFile, ET.ParseError, KeyError, ValueError, RuntimeError) as exc:
        parser.error(f"无法读取 DOCX 文档，原目录未改动。{exc}")
    if not parsed:
        parser.error("文档中没有可识别的媒体模型表格，原目录未改动")
    cat = build_catalog(parsed)
    emit(cat, OUT)
    bycat = {}
    for v in parsed.values():
        bycat[v["category"]] = bycat.get(v["category"], 0) + 1
    print("MODELS:", len(cat), bycat)
    print("WROTE:", OUT)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
