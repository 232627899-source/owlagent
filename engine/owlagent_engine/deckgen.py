# -*- coding: utf-8 -*-
"""把《通用培训课件生成程序》植入 OwlAgent 后的调用桥（2026-10-22 用户拍板：以它为准）。

为什么要有这一层：
  · OwlAgent 原有的 PPT 渲染器是「自己的一套版式」，无论怎么调色，都不可能和那个程序 26 种版式逐页一致；
  · 用户的要求是「所有默认设置都以它为准」，那就直接把它的生成器随包带上，出稿时调它——版式/图标/背景/配色天然同源。

分工：
  · 这里只负责「按它的输入约定准备一个课件文件夹 → 调 node generate.js → 取回 .pptx」；
  · 旧渲染器原样保留：没装 Node / 没装依赖 / 调失败时照旧走旧的，绝不因为新链路让 PPT 出不来（铁律 0）。

输入约定（与程序 README 一致）：文件夹里放 课件.md + 图片/（logo.png、产品/照片…），课件.md 头部是
标题/副标题/公司/页脚/主讲/日期/LOGO/主色/辅色/字体/风格 这些字段，后面是 ## 部分 / ### 页 / 要点。
"""
from __future__ import annotations

import glob
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import procutil, toolpaths


def _app_root() -> Path:
    # engine/owlagent_engine/deckgen.py → 上两级就是 app 根（仓库根或安装目录）
    return Path(__file__).resolve().parents[2]


def program_dir() -> Path:
    return _app_root() / "tools" / "training-deck"


def node_exe() -> str | None:
    if os.name != "nt":
        return toolpaths.find("node")
    env = os.environ.get("OWLAGENT_NODE")
    if env and Path(env).exists():
        return env
    # 包里布局：<安装目录>\runtime\node\node.exe，而 app 根是 <安装目录>\app —— 两处都看一遍。
    for cand in (_app_root() / "runtime" / "node" / "node.exe",
                 _app_root().parent / "runtime" / "node" / "node.exe"):
        if cand.exists():
            return str(cand)
    return shutil.which("node")


def available() -> tuple[bool, str]:
    d = program_dir()
    if not (d / "generate.js").exists():
        return False, "没找到内置的课件生成程序（%s）" % d
    if not (d / "node_modules" / "pptxgenjs").exists():
        return False, "内置课件生成程序依赖未安装（%s/node_modules 缺 pptxgenjs）" % d
    if not node_exe():
        return False, "本机找不到 Node 运行时，内置课件生成程序用不了"
    return True, ""


def _front_matter(opts: dict) -> str:
    lines = ["---"]
    def put(k, v):
        v = (v or "").strip() if isinstance(v, str) else v
        if v:
            lines.append("%s: %s" % (k, v))
    put("标题", opts.get("title"))
    put("副标题", opts.get("subtitle"))
    put("公司", opts.get("company"))
    put("页脚", opts.get("footer"))
    put("主讲", opts.get("presenter"))
    put("日期", opts.get("date"))
    if opts.get("logo"):
        put("LOGO", opts["logo"])
    put("主色", opts.get("primary"))
    put("辅色", opts.get("secondary"))
    put("字体", opts.get("font"))
    put("结尾标题", opts.get("closingTitle"))
    put("结尾副标题", opts.get("closingSubtitle"))
    put("联系人", opts.get("contact"))
    put("风格", opts.get("style"))
    lines.append("---")
    return "\n".join(lines) + "\n\n"


# 模型偶尔会把自己的「版式提示/占位符」写进正文（真机两版都中过）：这些行必须清掉，
#   否则参考程序会把它们当成正文印到页面上——「版式：双栏」「01 …」「版本：xxx」就是这么来的。
_META_LINE = re.compile(
    r"^\s*(?:版式|布局|layout)\s*[：:]"            # 版式：双栏
    r"|^\s*(?:版本|version)\s*[：:]"               # 版本：xxx
    r"|^\s*(?:PART|Part)\s*\d+\s*$"               # PART 05（章节号由程序自己排）
    r"|^\s*\d+\s*(?:…+|\.{3,})\s*$"              # 01 …
    r"|^\s*(?:…+|\.{3,})\s*$",                    # 单独一行省略号
    re.I,
)


def sanitize_outline(md: str) -> str:
    """清掉模型塞进正文的版式提示与占位符（不动任何真内容、不动图片引用）。"""
    # 模型常把「[图标 clock]」当成配图标写在要点前——参考程序是按标题关键词**自动配图标**的，
    #   这种方括号只会被当正文印到页面上（真机截图里就印着「[图标 clock] 人工挪车：…」），故一律删掉。
    md = re.sub(r"[\[【（(]\s*图标[\s/:：]*[^\]】）)]*[\]】）)]", "", md or "")
    md = re.sub(r"(?m)^(\s*[-*]\s+)[ \t]+", r"\1", md)  # 删完后把「-  」多出来的空格收掉
    # 要点前面自带的编号（「1. 」「（2）」「三、」）要去掉：参考程序会给每条自己加编号，
    #   不去就会印成「01 1  身份证」这种叠号（真机样张里出现过）。
    md = re.sub(r"(?m)^(\s*[-*]\s+)(?:\d{1,2}\s*[.、．)：:]|[（(]\d{1,2}[）)]|[一二三四五六七八九十]{1,3}\s*[、.．])\s*", r"\1", md)
    # 说话人开头的整行（「客户：…」「我们：…」「错误说法：…」）补成要点：
    #   程序的话术对话版式要「每条＝说话人+内容」，纯段落它只会排成一段文字（真机样张里就是纯文字页）。
    md = re.sub(r"(?m)^(?!\s*[-*#|>])\s*(客户|顾客|对方|买家|老板|采购|我们|错误说法|正确说法|不要说|要这样说|客户问|客户说)\s*([：:])", r"- \1\2", md)
    md = re.sub(r"[ \t]{2,}", " ", md)
    out = []
    for line in (md or "").splitlines():
        if _META_LINE.match(line):
            continue
        out.append(line)
    text = "\n".join(out)
    # 整页都是短句散段、没有一条要点时，程序只能排成「一段文字」或大号重点页——版式就单一了。
    #   把 2~6 句散段补成要点（不动一个字），交给程序排要点/卡片，整份才有的变。
    #   「小结：/金句：/一句话：/要义：」是收口句，不参与（补成要点会被当成普通条目）。
    try:
        _chunks = re.split(r"(?m)^(?=#{2,3} )", text)
        for _k, _ch in enumerate(_chunks):
            if not _ch.startswith("### "):
                continue
            _lines = _ch.splitlines()
            if any(_l.strip().startswith(("- ", "* ")) for _l in _lines):
                continue
            _plain = [i for i, _l in enumerate(_lines[1:], 1)
                      if _l.strip() and not _l.strip().startswith(("#", "|", "![", ">", "`"))
                      and not _l.strip().startswith(("小结：", "小结:", "金句：", "一句话：", "要义：", "takeaway"))]
            if 2 <= len(_plain) <= 6:
                for _i in _plain:
                    _lines[_i] = "- " + _lines[_i].strip()
                _chunks[_k] = "\n".join(_lines)
        text = "".join(_chunks)
    except Exception:  # noqa: BLE001 这一步失败不影响原样出稿
        pass
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip() + "\n" if text.strip() else text




def _split_outline(md: str) -> tuple[str, list[tuple[str, str, list[str]]]]:
    """拆成（封面区, [(章节标题, 章节正文, [页标题...])...]）——只为下面的规整服务，不改内容。"""
    head: list[str] = []
    parts: list[dict] = []
    cur = None
    for line in md.splitlines():
        if line.startswith("## "):
            cur = {"title": line[3:].strip(), "body": [], "pages": []}
            parts.append(cur)
        elif line.startswith("### "):
            if cur is None:
                cur = {"title": "", "body": [], "pages": []}
                parts.append(cur)
            cur["pages"].append(line[4:].strip())
            cur["body"].append(line)
        elif cur is None:
            head.append(line)
        else:
            cur["body"].append(line)
    return "\n".join(head), [(p["title"], "\n".join(p["body"]), p["pages"]) for p in parts]



# 参考程序认的版式名（lib/parse.js 的 LAYOUT_ALIASES，中文名这一侧）。
#   模型习惯写一行「版式：双栏」，而程序要的是标题后面的 `{双栏}`——这里把前者挂到上一条标题上。
_LAYOUT_WORDS = {
    "卡片", "要点", "列表", "表格", "数字", "数据", "对比", "流程", "步骤", "图文", "图片", "金句", "大字",
    "问答", "小测", "测验", "文字", "结尾", "多图", "图集", "相册", "宫格", "九宫格", "两栏", "双栏",
    "时间线", "历程", "大事记", "常见问题", "faq", "FAQ", "清单", "检查清单", "竖排步骤", "竖排", "重点",
    "重点加要点", "大图", "图在左", "左图", "图在右", "大数字",
}
_LAYOUT_LINE = re.compile(r"^\s*(?:版式|布局|layout)\s*[：:]\s*(.+?)\s*$", re.I)


def _attach_layout_directives(md: str) -> str:
    """把「版式：X」这一行挂到它上面最近的标题上（标题末尾补 `{X}`），并删掉这一行。"""
    lines = (md or "").splitlines()
    out: list[str] = []
    for line in lines:
        m = _LAYOUT_LINE.match(line)
        if m:
            name = m.group(1).strip().strip("{}（）()【】")
            if name in _LAYOUT_WORDS or name.lower() in _LAYOUT_WORDS:
                # 找上面最近的一条标题（## / ###）
                for j in range(len(out) - 1, -1, -1):
                    if out[j].startswith("## ") or out[j].startswith("### "):
                        if not out[j].rstrip().endswith("}"):
                            out[j] = out[j].rstrip() + " {%s}" % name
                        break
            continue  # 不管认不认，这一行都不进正文（认了就挂到标题上）
        out.append(line)
    return "\n".join(out)

def normalize_outline(md: str, force_merge: bool = False) -> str:
    """把模型写的初稿规整成参考程序吃得好的形状（第一轮就少犯错、不必回头重做）：

    ① 清掉版式提示/占位符（sanitize_outline）；
    ② 每个 ## 只配一个 ### 且标题与章节同名 → 去掉重复的 ###（否则一节出两张一样的页）；
    ③ 章节多于 6 → 并成 6 章以内（每章降为 ### 页）：程序的章节页底部有一条进度条，章一多就挤成「这次培…」这种截断字；
       同时把「22 页撑成 47 页」压回去（它每章自动配一张章节页）。
    """
    text = sanitize_outline(_attach_layout_directives(md))
    head, parts = _split_outline(text)
    # ② 同名重复页
    cleaned = []
    for title, body, pages in parts:
        if len(pages) == 1 and title and pages[0] == title:
            body = "\n".join(l for l in body.splitlines() if not l.startswith("### "))
        cleaned.append([title, body, pages])
    # ③ 章节多于 6 → 并到 6 章以内（章节页的进度条放不下更多，标题会被截成「这次培…」）
    if len(cleaned) > 6:
        size = max(1, -(-len(cleaned) // 6))  # ceil(n/6)
        merged: list[list] = []
        for i in range(0, len(cleaned), size):
            group = cleaned[i:i + size]
            chapter_title = group[0][0] or "第一部分"
            body_lines = []
            for t, b, pgs in group:
                body_lines.append("### " + (t or " ").strip())
                for line in b.splitlines():
                    if line.startswith("### "):
                        continue
                    body_lines.append(line)
            merged.append([chapter_title, "\n".join(body_lines), []])
        cleaned = merged
    out = [head.strip()] if head.strip() else []
    for title, body, _pages in cleaned:
        out.append("## " + title)
        out.append(body.strip())
    text = "\n\n".join(x for x in out if x)
    return re.sub(r"\n{3,}", "\n\n", text).strip() + "\n"


_BAD_TEXT = ("版式：", "版式:", "版本：", "版本:", "图1", "示例：", "xxx", "XXX", "TODO", "待补充")


def slide_count(data: bytes) -> int:
    """这份 pptx 有几页（读不出来就是 0，绝不影响交付）。"""
    try:
        import io as _io
        from pptx import Presentation

        return len(Presentation(_io.BytesIO(data)).slides)
    except Exception:  # noqa: BLE001
        return 0


def validate_pptx(data: bytes) -> list[str]:
    """出稿后的结构自检：把「必须回头重做」的硬伤在交付前挑出来（不完美但可读的不拦）。"""
    issues: list[str] = []
    try:
        import io as _io
        from pptx import Presentation

        prs = Presentation(_io.BytesIO(data))
        slides = list(prs.slides)
        if not slides:
            return ["一页都没生成"]
        texts: list[str] = []
        empty = 0
        for sl in slides:
            buf = []
            for sh in sl.shapes:
                if getattr(sh, "has_text_frame", False) and sh.text_frame:
                    buf.append(sh.text_frame.text or "")
            joined = " ".join(buf).strip()
            texts.append(joined)
            if not joined:
                empty += 1
        if empty > 1:
            issues.append("有 %d 页是空白页" % empty)
        blob = "\n".join(texts)
        for bad in _BAD_TEXT:
            if bad in blob:
                issues.append("页面上印出了占位符「%s」" % bad)
        dividers = sum(1 for t in texts if "PART" in t and len(t) < 80)
        if dividers > max(8, len(slides) // 2):
            issues.append("章节过渡页 %d 张（占 %d 页的一半以上），大纲多半是一章只配了一页" % (dividers, len(slides)))
        titles = [t.split("\n")[0][:40] for t in texts if t]
        dups = sum(1 for a, b in zip(titles, titles[1:]) if a and a == b)
        if dups >= 2:
            issues.append("有 %d 处连续两页标题重名（重做时最容易改坏的形态）" % dups)
    except Exception as e:  # noqa: BLE001 自检本身失败不拦交付
        return []
    return issues

_LAYOUT_REPORT = re.compile(r"第\s*(\d+)\s*页\s+(.*?)\s*→\s*(.+)（(自动|指定)）\s*$")
_LAST_LAYOUTS: list[tuple[int, str, str]] = []


def last_layouts() -> list[tuple[int, str, str]]:
    """上一次出稿每页用的版式（页码, 版式名, 自动/指定），来自程序的检查报告。"""
    return list(_LAST_LAYOUTS)


def _page_blocks(md: str):
    """把大纲拆成 [(标题行下标, 标题文本, 正文行列表)]——只认 ## / ###。"""
    lines = md.splitlines()
    heads = [i for i, l in enumerate(lines) if l.startswith("## ") or l.startswith("### ")]
    out = []
    for k, i in enumerate(heads):
        end = heads[k + 1] if k + 1 < len(heads) else len(lines)
        out.append((i, lines[i], lines[i + 1:end]))
    return out


def _pick_layout(head: str, body: str, used: dict, avoid: tuple = ()) -> str | None:
    """按内容挑一个**放得下**的版式；同样合适时避开已用多的那种（整份才不单调）。"""
    if "{" in head.split(" ", 1)[-1]:
        return None  # 已经指定了
    text = body.strip()
    if not text:
        return None
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    bullets = [l for l in lines if l.startswith("- ") or l.startswith("* ")]
    n = len(bullets)
    joined = "\n".join(bullets or lines)
    cands: list[str] = []
    if "|" in text and any(l.startswith("|") for l in lines):
        cands.append("表格")
    # 「问答」不在这里硬点：程序的 faq 版式要求每条的标题是问句，而模型常写成「客户问：…」这种
    #   说话人+问句，硬点会排成 Q1/Q2/Q3 的空答案卡（真机样张出现过）。交给程序自己按内容判。
    # 时间线/清单都要求「像样的多数」才算——一条里提了「禁止」「每月 10 日」就点清单/时间线，
    #   会把普通的卡片页排成清单或时间线（宁可少点，也别点错）。
    _date_n = sum(1 for _l in bullets if re.search(r"(\d{4}\s*年|第\s*[一二三四五六七八九十\d]+\s*个?\s*(周|月|步|阶段)|\d+\s*(周|月|天|日))", _l))
    if _date_n >= 3 and _date_n >= n / 2:
        cands.append("时间线")
    _ban_n = sum(1 for _l in bullets if re.search(r"(禁止|严禁|不得|不许|红线|违规)", _l))
    if _ban_n >= 3 and _ban_n >= n / 2:
        cands.append("清单")
    if "![" in text:
        cands.append("图文")
    # 话术对话（客户说/我们接、错误说法/正确说法）：不硬点——程序的 dialog 版式要每条标题就是说话人，
    #   我们一旦点了卡片，反而把它更合适的自动选择盖掉（真机：客户/我们两行被排成两张普通卡片）。
    _roles = ("客户", "顾客", "对方", "买家", "老板", "采购", "我们", "我", "错误说法", "正确说法", "不要说", "要这样说", "客户说", "客户问")
    _role_n = 0
    for _l in bullets:
        _head = re.split(r"[：:]", _l[2:], maxsplit=1)[0].strip() if len(_l) > 2 else ""
        if _head in _roles:
            _role_n += 1
    if _role_n >= 2:
        return None
    _avg = (sum(len(l) for l in bullets) / max(1, n)) if bullets else 0
    # 卡片是给「小标题：一句说明」的；每条四十多字还排卡片，字会缩得很小 → 改走要点/双栏。
    if n and n <= 6 and _avg <= 30 and sum(1 for l in bullets if "：" in l or ":" in l) >= max(2, n - 1):
        cands.append("卡片")
        # 卡片排多了，同页内容换「要点/双栏」也放得下——留作轮换，整份才不单调。
        cands.append("要点")
        if n >= 4:
            cands.append("双栏")
    if n >= 3 and _avg > 30:
        cands.append("要点")
    if 5 <= n <= 8 and max((len(l) for l in bullets), default=0) <= 16:
        cands.append("宫格")
    if 6 <= n <= 12:
        cands.append("双栏")
    if n and n <= 3 and re.search(r"\d", joined):
        cands.append("数字")
    if re.search(r"(第[一二三四五六七八九十\d]+步|步骤：|流程：)", joined):
        cands.append("流程")
    # 有要点、但没有更贴切的结构时，点「要点」：否则程序会因为页尾那句「小结」优先排成大重点页，
    #   十页里有八页是红块——这正是真机上「版式单一」的来源。
    if not cands and n >= 2:
        cands.append("要点")
        if n >= 4:
            cands.append("双栏")  # 留个轮换选择，免得十页全是同一种要点
    if not cands:
        return None
    # 整份版式太少、重出时要求换一种：先排掉要避开的；一个不剩时退到「要点/双栏/宫格」这几档通用的，
    #   绝不为了换花样硬塞放不下的版式（放不下程序会退回文字）。
    if avoid:
        rest = [c for c in cands if c not in avoid]
        if rest:
            cands = rest
        else:
            alts = [a for a in ("要点", "双栏", "宫格") if a not in avoid]
            if alts:
                cands = alts  # 交给下面的 used 排序轮着用，别五页全一个样
    # 用得最少的优先（同分按上面 cands 的顺序）
    cands.sort(key=lambda x: used.get(x, 0))
    # 同一种版式已经连用两页、还有别的合适选择时，换一种——整份才不会五页一个样（真机反复提过）。
    if len(cands) > 1 and used.get(cands[0], 0) >= 2:
        for _c in cands[1:]:
            if used.get(_c, 0) < 2:
                return _c
    return cands[0]


def _read_layout_report(work: str) -> list[tuple[int, str, str]]:
    """读程序写的检查报告，取每页用的版式（页码, 版式名, 自动/指定）。读不到就空表。"""
    path = os.path.join(work, "输出", "检查报告.txt")
    out: list[tuple[int, str, str]] = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                m = _LAYOUT_REPORT.search(line)
                if m:
                    out.append((int(m.group(1)), m.group(3).strip(), m.group(4)))
    except OSError:
        return []
    return out


def plan_layouts(md: str, avoid: tuple = ()) -> str:
    """没人指定版式的页，按内容挑一个合适的（同合适时挑用得最少的），减少整份一个样。"""
    lines = md.splitlines()
    used: dict[str, int] = {}
    for idx, head, body in _page_blocks(md):
        if not head.startswith("### "):
            # ## 章节页只在其正文自带内容时才考虑（有 ### 的章节交给子页）
            if any(l.strip() for l in body if l.strip().startswith(("- ", "* "))):
                pass
            else:
                continue
        name = _pick_layout(head, "\n".join(body), used, avoid)
        if name:
            lines[idx] = head.rstrip() + " {%s}" % name
            used[name] = used.get(name, 0) + 1
    return "\n".join(lines)

def _logo_for_theme(src: str, dst: str, dark: bool) -> str:
    """深/浅两套皮肤各自的 LOGO 处理（与程序同源：深色把黑灰字变白、去掉白底；浅色把白字变深、去掉白底）。

    直接调它自己的 lib/palette.js——绝不另写一份算法（同一逻辑只留一处真源）。失败就用原图。
    """
    fn = "logoForDark" if dark else "logoForLight"
    code = (
        "const p=require('./lib/palette.js');"
        "p.%s(process.argv[1],process.argv[2])"
        ".then(()=>process.exit(0))"
        ".catch(e=>{console.error(String(e&&e.message||e));process.exit(1)});"
    ) % fn
    try:
        r = procutil.run([node_exe(), "-e", code, src, dst], cwd=str(program_dir()),
                         capture_output=True, timeout=60)
        if r.returncode == 0 and os.path.exists(dst) and os.path.getsize(dst) > 0:
            return dst
    except Exception:  # noqa: BLE001 处理失败就用原图，绝不因此不出稿
        pass
    return src


def _normalize_pptx_package(data: bytes) -> bytes:
    """同一段落只保留首份段落属性，正文、样式、媒体和页数不变。"""
    import io
    import zipfile
    from lxml import etree

    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as source, zipfile.ZipFile(out, "w") as target:
        for item in source.infolist():
            payload = source.read(item.filename)
            if item.filename.endswith(".xml"):
                root = etree.fromstring(payload)
                for paragraph in root.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}p"):
                    for duplicate in paragraph.findall("{http://schemas.openxmlformats.org/drawingml/2006/main}pPr")[1:]:
                        paragraph.remove(duplicate)
                payload = etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)
            target.writestr(item, payload)
    result = out.getvalue()
    with zipfile.ZipFile(io.BytesIO(result)) as check:
        bad = check.testzip()
        if bad:
            raise ValueError("PPTX 包校验失败：" + bad)
    return result


def generate(
    markdown: str,
    *,
    title: str = "",
    subtitle: str = "",
    style: str = "浅色科技",
    logo_bytes: bytes | None = None,
    primary: str = "",
    secondary: str = "",
    font: str = "",
    company: str = "",
    footer: str = "",
    presenter: str = "",
    date: str = "",
    closingTitle: str = "",
    closingSubtitle: str = "",
    contact: str = "",
    images: dict[str, bytes] | None = None,
    timeout: float = 300.0,
    avoid_layouts: tuple = (),
) -> bytes | None:
    """按参考程序的约定生成 .pptx；不可用/出错 → None（调用方回落旧渲染器）。"""
    ok, _why = available()
    if not ok:
        return None
    work = tempfile.mkdtemp(prefix="owl-deck-")
    try:
        img_dir = os.path.join(work, "图片")
        os.makedirs(img_dir, exist_ok=True)
        logo_rel = ""
        if logo_bytes:
            raw_path = os.path.join(img_dir, "logo-raw.png")
            with open(raw_path, "wb") as f:
                f.write(logo_bytes)
            themed = _logo_for_theme(raw_path, os.path.join(img_dir, "logo.png"), dark=("深" in str(style)))
            if themed != os.path.join(img_dir, "logo.png"):
                shutil.copyfile(themed, os.path.join(img_dir, "logo.png"))
            logo_rel = "图片/logo.png"
        for name, data in (images or {}).items():
            safe = os.path.basename(str(name)).replace("\\", "_").replace("/", "_")
            if safe and data:
                with open(os.path.join(img_dir, safe), "wb") as f:
                    f.write(data)
        # 封面副标题：程序只认设置区的「副标题:」，正文里写什么都不上封面（真机封面只有大标题）。
        #   模型写一行 `> 副标题` 或 `副标题：…` 时，取出来放进设置区，并把这一行从正文里去掉。
        _src = markdown or ""
        if not (subtitle or "").strip():
            _lines = _src.splitlines()
            for _i, _line in enumerate(_lines):
                _s = _line.strip()
                if _s.startswith("## "):
                    break
                if _s.startswith("> "):
                    subtitle = _s[2:].strip()
                    _lines = [_l for _j, _l in enumerate(_lines) if _j != _i]
                    _src = "\n".join(_lines)
                    break
                if _s.startswith(("副标题：", "副标题:")):
                    subtitle = _s.split("：", 1)[-1].split(":", 1)[-1].strip()
                    _lines = [_l for _j, _l in enumerate(_lines) if _j != _i]
                    _src = "\n".join(_lines)
                    break
            if not subtitle:
                # 退一步：`##` 之前单独一句短话（不是标题/表格/图/要点）也当副标题。
                for _i, _line in enumerate(_src.splitlines()):
                    _s = _line.strip()
                    if _s.startswith("## "):
                        break
                    if (2 <= len(_s) <= 40 and not _s.startswith(("#", "|", "![", ">", "-", "*", "`", "---"))
                            and not _s.endswith("：") and "：" not in _s[:6]):
                        subtitle = _s
                        _ls = _src.splitlines()
                        _src = "\n".join(_l for _j, _l in enumerate(_ls) if _j != _i)
                        break
        body = normalize_outline(plan_layouts(_src, avoid=avoid_layouts))
        md = _front_matter({
            "title": title, "subtitle": subtitle, "company": company, "footer": footer,
            "presenter": presenter, "date": date, "logo": logo_rel,
            "closingTitle": closingTitle, "closingSubtitle": closingSubtitle, "contact": contact,
            "primary": primary, "secondary": secondary, "font": font, "style": style,
        }) + body
        with open(os.path.join(work, "课件.md"), "w", encoding="utf-8") as f:
            f.write(md)
        env = dict(os.environ)
        env.setdefault("PYTHONIOENCODING", "utf-8")
        # 章节页底部那条进度条默认关（标题一长就被截成「卖点三：24 小时连…」）；要恢复原生样式设 DECK_NO_SECTION_BAR=0。
        env.setdefault("DECK_NO_SECTION_BAR", "1")
        proc = procutil.run(
            [node_exe(), "generate.js", work],
            whole_tree=True,
            cwd=str(program_dir()),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            env=env,
        )
        if proc.returncode != 0:
            return None
        global _LAST_LAYOUTS
        _LAST_LAYOUTS = _read_layout_report(work)
        outs = sorted(glob.glob(os.path.join(work, "输出", "*.pptx")))
        if not outs:
            return None
        with open(outs[0], "rb") as f:
            data = f.read()
        return _normalize_pptx_package(data) if data else None
    except Exception:  # noqa: BLE001 任何一步失手都只回落，绝不让 PPT 出不来
        return None
    finally:
        shutil.rmtree(work, ignore_errors=True)