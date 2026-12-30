# -*- coding: utf-8 -*-
"""工具参数按说明书声明的类型规整（2026-09-23·工具冒烟抓到）。

模型偶尔把参数类型传错——该传文字的传成数字（`"query": 2026`）、开关传成字符串（`"append": "false"`）、
列表传成一段 JSON 文字（`"steps": "[\\"a\\", \\"b\\"]"`）。过去两种后果：
  ① 工具里一 `.strip()` 就崩，回执是一句英文「'int' object has no attribute 'strip'」——模型看不懂该改什么，原样重试白转几轮；
  ② 更要紧：开关按「有值就算开」读，字符串 "false" 被当成**开**——续写（append）把本该覆盖的文件重复追加、
     允许整体重写（allow_rewrite）绕过「改局部却整篇写丢」的护栏、删文件 force 绕过「还被代码引用就不让删」的检查。
这里在统一入口（tools._run_tool_impl）按每件工具说明书里写明的类型先规整一遍：
**只动类型对不上、又能无歧义换过来的**；换不了的原样交给工具自己报（绝不瞎猜）；类型本就对的一个字不变。
纯函数、零 IO、不改入参对象。
"""
import json
import re

_TRUE = {"true", "1", "yes", "y", "on", "是", "对", "开"}
_FALSE = {"false", "0", "no", "n", "off", "否", "不", "关", "", "none", "null"}
_INT_RE = re.compile(r"^[+-]?\d+$")
_NUM_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")


def _coerce(schema, v):
    """按单个参数的说明（JSON Schema 片段）规整一个值；认不准就原样返回。"""
    if not isinstance(schema, dict):
        return v
    t = schema.get("type")
    if t == "boolean":
        if isinstance(v, str):
            s = v.strip().lower()
            if s in _TRUE:
                return True
            if s in _FALSE:
                return False
            return v
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return bool(v)
        return v
    if t == "string":
        if isinstance(v, bool):
            return "true" if v else "false"
        if isinstance(v, int):
            return str(v)
        if isinstance(v, float):
            return str(int(v)) if v.is_integer() else repr(v)
        return v
    if t == "integer":
        if isinstance(v, str) and _INT_RE.match(v.strip()):
            return int(v.strip())
        if isinstance(v, float) and not isinstance(v, bool) and v.is_integer():
            return int(v)
        return v
    if t == "number":
        if isinstance(v, str) and _NUM_RE.match(v.strip()):
            s = v.strip()
            return int(s) if _INT_RE.match(s) else float(s)
        return v
    if t == "array":
        if isinstance(v, str):
            s = v.strip()
            if not (s.startswith("[") and s.endswith("]")):
                return v  # 一段普通文字：不擅自包成列表（有的工具自己认「单个字符串」）
            try:
                j = json.loads(s)
            except ValueError:
                return v
            if not isinstance(j, list):
                return v
            v = j
        if isinstance(v, list):
            items = schema.get("items")
            if isinstance(items, dict) and items.get("type") in ("string", "integer", "number", "boolean"):
                return [_coerce(items, x) for x in v]
        return v
    if t == "object":
        if isinstance(v, str):
            s = v.strip()
            if s.startswith("{") and s.endswith("}"):
                try:
                    j = json.loads(s)
                except ValueError:
                    return v
                if isinstance(j, dict):
                    return j
        return v
    return v  # 没写类型 / 类型是组合写法（["string","null"]）：不猜


def coerce_tool_args(params_schema, args):
    """按工具说明书（parameters）声明的类型规整参数，返回新 dict；说明书里没有的参数、值为 None 的都原样保留。"""
    if not isinstance(args, dict) or not isinstance(params_schema, dict):
        return args
    props = params_schema.get("properties")
    if not isinstance(props, dict) or not props:
        return args
    out = dict(args)
    for k, v in args.items():
        if v is not None and k in props:
            out[k] = _coerce(props[k], v)
    return out


# —— 路径里的网页转义还原（2026-09-27 云端自检 F-04：某对话模型经中转站把工具参数里的「&」写成「&amp;」，文件真的落成
#    「名字 &amp; 特殊.txt」，再按原名读 / 发 / 合并就找不到）。只动路径类参数、只认带分号的严格写法（&copy 这种老写法不认）；
#    原样那个路径本来就存在（真有这么个名字）就不动；文件内容、命令、改前改后的原文一律不碰——网页、XML 文件里本就该有 &amp;。 ——
PATH_ARG_KEYS = frozenset({"path", "paths", "src", "dst", "cwd", "dir", "dest_dir", "folder", "source_folder", "source_path", "save_to"})
_ENTITY_RE = re.compile(r"&(amp|lt|gt|quot|apos|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});")
_NAMED = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}


def _unentity(s):
    def rep(m):
        k = m.group(1)
        if k in _NAMED:
            return _NAMED[k]
        try:
            n = int(k[2:], 16) if k[1:2] in ("x", "X") else int(k[1:])
            return chr(n) if 0 < n <= 0x10FFFF else m.group(0)
        except ValueError:
            return m.group(0)
    return _ENTITY_RE.sub(rep, s)


def unescape_path_args(args, exists):
    """路径类参数里被转义的字还原回来；exists(原样路径) 为真的不动。返回 (新参数, 还原过的参数名)，不改入参对象。"""
    if not isinstance(args, dict):
        return args, []
    out, changed = args, []
    for k in sorted(PATH_ARG_KEYS & set(args)):
        v = args[k]
        vals = v if isinstance(v, list) else [v]
        new = [(_unentity(x) if isinstance(x, str) and "&" in x and not exists(x) else x) for x in vals]
        if new != vals:
            if out is args:
                out = dict(args)
            out[k] = new if isinstance(v, list) else new[0]
            changed.append(k)
    return out, changed


# 工具自己出错时给模型的一句人话（只对「参数形状不对」这几类程序错误加；别的错误原样报，不瞎指路）
_ARG_ERR_TYPES = (TypeError, AttributeError, KeyError, ValueError, IndexError)


def arg_error_hint(e) -> str:
    if isinstance(e, _ARG_ERR_TYPES):
        return "（多半是参数的格式或取值不对：对照这件工具的参数说明改了再调，别原样重试）"
    return ""
