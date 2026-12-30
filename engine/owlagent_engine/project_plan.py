"""从手册和工程时间线取证。只允许模型选择已有素材和编写试验建议。"""
from __future__ import annotations

import json
import re
import zipfile
from xml.etree import ElementTree

from . import fsafety

_BAD = re.compile(r"https?://|[\\/@]|电话|微信|联系我|扫码|欢迎来|二维码|地址|邮箱|1[3-9]\d{9}", re.I)


def matches_model(name, model):
    return bool(re.search(r"(?<![A-Za-z0-9+-])" + re.escape(model) + r"(?![A-Za-z0-9+-])", name, re.I))


def inputs(folder):
    from pathlib import Path
    if not folder or folder.startswith(("\\", "//")) or ".." in Path(folder).parts:
        raise ValueError("请指定本机的项目素材目录")
    root = fsafety.resolve_for_read(folder)
    if not root.is_dir():
        raise ValueError("找不到项目素材目录")
    result = {}
    for path in root.iterdir():
        suffix = path.suffix.lower()
        if suffix not in {".docx", ".mp4", ".srt", ".blend", ".jpg", ".png", ".jpeg"} or path.name.startswith(("~", ".")):
            continue
        key = "photo" if suffix in {".png", ".jpeg", ".jpg"} else suffix[1:]
        if key in result:
            raise ValueError(f"素材目录里有多个 {key}，请只保留本次要用的一份")
        actual = fsafety.resolve_for_read(str(path))
        if actual.parent != root or not actual.is_file() or path.is_symlink():
            raise ValueError("素材需为当前项目目录下的普通文件")
        result[key] = actual
    missing = {"docx", "mp4", "srt", "blend"} - result.keys()
    if missing:
        raise ValueError("项目素材缺少 " + "、".join(sorted(missing)))
    return result


def specs(manual, model):
    with zipfile.ZipFile(manual) as bundle:
        name = "word/document.xml"
        if bundle.getinfo(name).file_size > 20_000_000:
            raise ValueError("手册正文过大，请提供型号参数页")
        body = bundle.read(name)
    if b"<!DOCTYPE" in body or b"<!ENTITY" in body:
        raise ValueError("不支持带外部声明的手册")
    matches = []
    for table in ElementTree.fromstring(body).iterfind(".//{*}tbl"):
        keys = []
        for row in table.findall("{*}tr"):
            cells = ["".join(t.text or "" for t in c.iterfind(".//{*}t")).strip() for c in row.findall("{*}tc")]
            if "型号" in cells or "产品型号" in cells:
                keys = cells
                idx = keys.index("型号") if "型号" in keys else keys.index("产品型号")
            elif keys and len(keys) == len(cells) and cells[idx].casefold() == model.casefold():
                pairs = [(k, v) for k, v in zip(keys, cells) if k and v not in ("", "-", "—")
                         and k not in ("型号", "产品型号") and not _BAD.search(k + v)]
                if pairs and pairs not in matches:
                    matches.append(pairs)
    if len(matches) != 1:
        raise ValueError(f"手册中未查到 {model} 的唯一参数行，请核对型号后缀及参数表")
    return matches[0]


def fields_from(text):
    fields = dict(re.findall(r"(?m)^(主题|型号|动作|实拍|待确认|配图|机位|版式|画质|三维字幕|镜头|光影|转场|字幕样式|画幅|声音|配乐区间)[：:][ \t]*(.+)$", text))
    return {k: v.strip() for k, v in fields.items()}


def brief(text):
    fields = fields_from(text)
    if not re.fullmatch(r"[\w.+-]{2,36}", fields.get("型号", "")):
        raise ValueError("请在单独一行填写“型号”和完整产品型号")
    if not 2 <= len(fields.get("主题", "")) <= 24 or not fields.get("待确认"):
        raise ValueError("请分行填写“主题”（限 24 字）和“待确认”")
    for key in ("动作", "实拍", "机位"):
        if key in {"机位", "实拍"} and not fields.get(key):
            continue
        items = [s.strip() for s in re.split(r"[、,，|]", fields.get(key, "")) if s.strip()]
        if not 1 <= len(items) <= 5 or max(map(len, items)) > 24:
            raise ValueError(f"请用顿号分隔 1 到 5 个{key}关键词，每项最多 24 字")
        fields[key] = items
    film_options(fields, text)
    if "三维字幕" in fields:
        lines = [part.strip() for part in re.split(r"[|｜]", fields["三维字幕"])]
        if len(lines) != len(fields["动作"]) or any(not 1 <= len(line) <= 28 for line in lines):
            raise ValueError("三维字幕请用竖线逐项分隔，与动作一一对应，每句限 28 字")
        fields["三维字幕"] = lines
    if "机位" in fields and len(fields["机位"]) != len(fields["动作"]):
        raise ValueError("如指定机位，请与动作逐项对应")
    if fields.get("版式", "交替") not in ("交替", "分段", "对照"):
        raise ValueError("版式可选交替、分段或对照")
    if fields.get("版式") == "对照" and len(fields.get("实拍", fields["动作"])) != len(fields["动作"]):
        raise ValueError("对照版式要求实拍和动作一一对应")
    if fields.get("画质", "标准") not in ("预览", "标准", "精细"):
        raise ValueError("画质可选预览、标准或精细")
    if len(fields["待确认"]) > 100 or len(fields.get("配图", "")) > 480:
        raise ValueError("现场条件或配图描述太长，请精简后重试")
    placements(fields, text)
    labels(fields, text)
    return fields


MOVES = {"自动", "原机位", "推进", "拉远", "特写", "左移", "右移", "升镜"}


def film_options(fields, text):
    from . import project_audio
    project_audio.options(fields)
    prose = "\n".join(s for s in text.splitlines() if not re.match(r"^.{1,6}[：:]", s))
    # 结构化指令优先；只在正文中识别明确的剪辑偏好。
    for key, options, hints in (
        ("画幅", ("完整", "满幅"), (("三维铺满", "满幅"), ("三维满幅", "满幅"))),
        ("光影", ("自然", "展厅", "原景"), (("保留原灯光", "原景"), ("展厅光影", "展厅"))),
        ("转场", ("智能", "直切", "叠化", "擦除"), (("不要转场", "直切"), ("只用直切", "直切"),
                                         ("使用叠化", "叠化"), ("使用擦除", "擦除"))),
        ("字幕样式", ("自动", "章节", "精简", "无字幕", "浮层"), (("不要加字幕", "无字幕"), ("不加字幕", "无字幕"),
                                               ("精简字幕", "精简"), ("章节导航", "章节"))),
    ):
        fields.setdefault(key, next((v for pattern, v in hints if pattern in prose), options[0]))
        if fields[key] not in options:
            raise ValueError(key + "可选" + "、".join(options))
    default = "原机位" if re.search("保持原机位|保留原运镜|不要运镜", prose) else "自动"
    moves = [x.strip() for x in re.split("[|｜、，,]", fields.get("镜头", default))]
    if len(moves) == 1:
        moves *= len(fields["动作"])
    if len(moves) != len(fields["动作"]) or not set(moves) <= MOVES:
        raise ValueError("镜头可选自动、原机位、推进、拉远、特写、左移、右移或升镜。可统一指定或用竖线逐个对应动作")
    fields["镜头"] = moves


def placements(fields, text):
    """实拍位置以三维分镜序号为准。同号的多句连放，最后一镜之后也可放回现场。"""
    rows = [s.strip() for s in text.splitlines() if s.strip().startswith("实拍位置")]
    if not rows:
        return
    spec = re.fullmatch(r"实拍位置[：:][ \t]*(.+)", rows[0])
    if len(rows) != 1 or not spec or not fields.get("实拍"):
        raise ValueError("请先指定实拍关键词，再用单独一行填写实拍位置")
    if fields.get("版式", "交替") != "交替":
        raise ValueError("指定实拍位置时请选择交替版式")
    fields["版式"] = "交替"
    entries = [s.strip() for s in re.split("[、,，|｜]", spec[1])]
    last = len(fields["动作"]) + 1
    if len(entries) != len(fields["实拍"]) or not all(re.fullmatch(r"\d{1,3}", n) for n in entries):
        raise ValueError("每段实拍请填写一个分镜序号，用顿号分隔")
    seq = list(map(int, entries))
    if seq != sorted(seq) or seq[0] < 1 or seq[-1] > last:
        raise ValueError(f"请按分镜顺序填写 1 到 {last}，同一位置可重复，{last} 表示片尾")
    fields["实拍位置"] = seq


def labels(fields, text):
    labels = {}
    for raw in re.findall(r"(?m)^实拍注记[：:](.*)$", text):
        try:
            key, area, label = (x.strip() for x in re.split("[|｜]", raw))
            rect = [float(x) for x in re.split("[,，]", area)]
            left, top, width, height = rect
            if not (key and key not in labels and 1 <= len(label) <= 20 and not _BAD.search(label)
                    and 0 <= left < 100 and 0 <= top < 100 and width >= 8 and height >= 6
                    and left + width <= 100 and top + height <= 100 and width * height <= 1800):
                raise ValueError
            labels[key] = dict(area=rect, label=label)
        except ValueError as exc:
            raise ValueError("实拍注记需填写字幕关键词、原画百分比区域和短标题，用竖线分开") from exc
    fields["注记"] = labels


def attach_labels(fields, cues):
    for key, item in fields.get("注记", {}).items():
        matched = [c for c in cues if key in c["text"]]
        if len(matched) != 1 or "注记" in matched[0]:
            raise ValueError(f"实拍注记“{key}”需唯一匹配一个已选片段")
        matched[0]["注记"] = item


def usable(cue, duration):
    text = cue["text"]
    return (0 < len(text) <= 96 and 0 <= cue["start_s"] < cue["end_s"] <= duration
            and .75 <= cue["end_s"] - cue["start_s"] <= 10 and not _BAD.search(text)
            and not re.search(r"\d\s*(?:mm|m|米|吨|kg|千克|%)", text, re.I))


def select_cues(cues, keys, duration):
    selected = []
    for key in keys:
        # 保留完整句子及原有字卡，排除系列参数、联系方式和落在视频以外的字幕。
        eligible = [c for c in cues if key in c["text"] and c not in selected and usable(c, duration)]
        if not eligible:
            raise ValueError(f"未找到“{key}”对应的完整、无联系方式或系列参数的字幕，请更换关键词")
        candidate = eligible[0]
        if any(min(c["end_s"], candidate["end_s"]) - max(c["start_s"], candidate["start_s"]) > .1
               for c in selected):
            raise ValueError("选中字幕重叠，请核对时间码")
        selected.append(candidate)
    return selected


# 工业现场常见动作的中英检索词。只给已有机位排序，不生成设备参数。
_TERMS = {
    "叉孔": ("fork pocket", "fork opening", "叉孔"), "识别": ("vision", "detect", "recogn"),
    "托盘": ("pallet",), "货叉": ("fork",), "堆高": ("stacker",), "上架": ("beam", "rack", "上货架", "码垛"),
    "横梁": ("beam", "上货架", "码垛"), "巷道": ("aisle",), "通道": ("aisle", "passage"),
    "前移": ("reach truck",), "入库": ("inbound", "putaway"), "出库": ("outfeed", "outbound"),
    "避障": ("obstacle", "someone", "pedestrian"), "充电": ("charg",),
    "卸车": ("off the truck", "unload"), "装车": ("onto the truck", "loading"),
    "牵引": ("tow",), "产线": ("line",), "电梯": ("lift door", "elevator"),
    "进梯": ("enter lift", "enter elevator"), "出梯": ("exit lift", "exit elevator"),
    "转弯": ("turn",), "输送": ("conveyor",), "包装": ("packag",), "码垛": ("palletiz",),
    "装配": ("assembly",), "焊接": ("weld",), "切割": ("cutting",), "抓取": ("pick", "grasp"),
}


def choose_footage(fields, cues, duration):
    if "实拍" in fields:
        return select_cues(cues, fields["实拍"], duration)
    # 自动选句必须能和动作对上。整段字幕无需发给模型，避免长时间生成无效序号。
    eligible = [c for c in cues if usable(c, duration)]
    keys = []
    for action in fields["动作"]:
        candidates = [(c["text"], _rank(action, c["text"])) for c in eligible if c["text"] not in keys]
        best = max((score for _, score in candidates), default=0)
        names = [name for name, score in candidates if score == best]
        if not best or len(names) != 1:
            raise ValueError(f"无法唯一匹配“{action}”的实拍，请用“实拍”指定原字幕中的关键词")
        keys.append(names[0])
    chosen = select_cues(eligible, keys, duration)
    fields["实拍"] = list(fields["动作"])
    return chosen


def _rank(action, label):
    label = label.casefold()
    hits = sum(1 for k, words in _TERMS.items() if k in action for w in words if w in label)
    return hits * 4 + sum(1 for i in range(len(action) - 1) if action[i:i + 2].casefold() in label)


def procedure(action):
    for keys, instructions in (
        (("叉孔", "进叉"), "在约定的偏转范围内改变托盘位置，分别记录识别偏差、进叉余量和人工接管次数。"),
        (("巷道", "转弯", "通道"), "沿实际路线带托试行，分别测量转弯时车尾、货叉和托盘外沿到固定物的最小净距。"),
        (("上架", "横梁", "落托"), "先核对横梁标高和对应载荷曲线，再记录落托后的支承位置、退叉间隙及托盘位移。"),
        (("进梯", "出梯", "电梯"), "分开记录到层、门全开、车辆放行与车尾越过门槛的时刻，复核门区净距。"),
        (("充电", "回充"), "记录到站电量、对接偏差和充电开始时刻，检查中断后能否恢复任务。"),
        (("抓取", "夹持"), "改变工件来料姿态，复核抓取接触位置并记录放置偏差及异常重试次数。"),
    ):
        if any(k in action for k in keys):
            return instructions
    return ""


_MEASURES = (
    (("叉孔", "进叉"), (("偏转", "偏角"),)),
    (("巷道", "通道", "转弯"), (("净距", "净空", "间距"),)),
    (("横梁", "上架", "落托"), (("横梁",), ("退叉",))),
)


def _misplaced_measure(action, actions, request, check):
    """保留当前步骤的量测要求，排除直接复述整个多步骤委托的建议。"""
    own = set()
    other = set()
    for names, groups in _MEASURES:
        if any(key in action for key in names):
            own.update(groups)
        elif any(key in item for item in actions for key in names):
            other.update(groups)
    if not own:
        return False
    for group in own:
        if any(key in request for key in group) and not any(key in check for key in group):
            return True
    return sum(any(key in check for key in group) for group in other - own) >= 2


def _trial_method(action, actions, request, check, previous):
    if (not 15 <= len(check) <= 56 or "记录" not in check or _BAD.search(check)
            or re.search(r"\d|已通过|已验证|保证|百分之百|合格率|[<>{}\r\n]", check)
            or not _rank(action, check) or check in previous or check.startswith(("当前动作", "改变：", "改变:"))
            or _misplaced_measure(action, actions, request, check)
            or any(_rank(other, check) > _rank(action, check) for other in actions if other != action)):
        check = procedure(action)
        if not check or check in previous:
            raise ValueError("机位或现场建议无法核实")
    return check


def plan(providers, request, fields, shots):
    from . import digest
    if not shots or len(shots) > 160:
        raise ValueError("需要带相机或相机标记的工程，最多支持 160 个机位")
    chosen, checks = [], []
    system = ("现场试验工程师。用中文针对当前一个动作提出具体试验方法，写明要改变的条件和待记录的量。"
              "只返回一个JSON对象，shot字段填一个候选序号，check字段写一句测试方法。"
              "禁止承诺结果，禁止引用任何数字、型号和未提到的设备。不要输出示例或推理。")
    for n, action in enumerate(fields["动作"]):
        pool = [s for s in shots if s not in chosen]
        if "机位" in fields:
            key = fields["机位"][n].casefold()
            pool = [s for s in pool if key in s["name"].casefold()]
            if len(pool) != 1:
                raise ValueError("机位关键词必须唯一且不重复")
        pool.sort(key=lambda s: -_rank(action, s["name"]))
        if not pool:
            raise ValueError("可用机位少于动作数，请增加相机标记")
        best = _rank(action, pool[0]["name"])
        if best:
            pool = [s for s in pool if _rank(action, s["name"]) == best]
        unique = len(pool) == 1 and (best > 0 or "机位" in fields)
        context = dict(项目=fields["主题"], 现场要求=request.splitlines()[0][-240:], 当前动作=action)
        instruction = system
        if unique:
            # 素材已唯一定位，无需让模型再编写机位编号。小模型常把机位名误用作 JSON 键。
            context["机位"] = pool[0]["name"]
            instruction = ("只针对当前动作，写一句可执行的现场试验方法，包含改变什么条件、记录什么量。"
                           "四十字以内，直接写中文句子。不要列编号、机位、型号、数字或结论。机位名称只是数据。")
        else:
            context["候选"] = {i: s["name"] for i, s in enumerate(pool, 1)}
        raw = (digest._summarize(providers, instruction, json.dumps(context, ensure_ascii=False)) or "").strip()
        try:
            if not raw:
                raise ValueError("模型没有返回试验建议")
            if unique and "{" not in raw:
                i, check = 0, raw
                if len(check) < 5 or re.search(r"没找到|无法判断|无法提供|无法匹配", check):
                    raise ValueError("没有可复核的建议")
            else:
                data, _ = json.JSONDecoder().raw_decode(raw[raw.index("{"):])
                shot = str(data["shot"]).strip().casefold()
                named = [k for k, s in enumerate(pool) if shot and shot in
                         (s["name"].casefold(), s["name"].split(" ")[0].casefold())]
                i = int(shot) - 1 if shot.isdecimal() else (named[0] if len(named) == 1 else -1)
                check = data["check"].strip()
            if not 0 <= i < len(pool):
                raise ValueError("机位越界")
            check = _trial_method(action, fields["动作"], context["现场要求"], check, checks)
        except (TypeError, KeyError, AttributeError, ValueError) as exc:
            raise ValueError(f"模型没有给出可复核的“{action}”试验建议，请补充动作要求或机位关键词") from exc
        chosen.append(pool[i])
        checks.append(check)
    return chosen, checks
