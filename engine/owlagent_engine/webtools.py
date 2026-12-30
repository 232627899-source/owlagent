# -*- coding: utf-8 -*-
"""网页抓取与搜索工具族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7）：
web_fetch / web_search 两工具 + DuckDuckGo/Bing 双引擎结果解析 + 网页正文提取器（块级分段·表格补空格）
+ 抓取临时台账衔接 + 依据来源登记（_push_source/_push_web_source）。
★ 状态口径：族内对 tools.py 可变全局的读取一律经 `_t.`（from . import tools）运行期读取——
  依据来源累加器 _PENDING_SOURCES 留在 tools.py（pop_pending_sources 由 agent 主循环 import 调用），
  本模块的 _t._PENDING_SOURCES.append 与其「排空即换新表」语义完全一致（绝不 import 时绑定快照）。
  tools.py 在文件尾部 from .webtools import ... 原样再导出（工具注册表与豆包搜索的调用面不变）。
"""
import base64
import re
import time
import urllib.parse
import urllib.request

from html.parser import HTMLParser

from . import tools as _t  # 运行期读 tools 的可变全局（见模块 docstring）
from . import fetchledger  # 网页抓取·临时进度台账（去重 + 断点续抓 + 完事自动清理）
from . import fsafety  # spill 落盘走同一安全闸
# SSRF 安全闸（is_safe_url/build_web_opener/safe_web_opener）经 _t. 运行期读——测试 mock 的是 tools.X，这里必须穿透。
from . import net as _net  # fake-IP 形态旗标（一次性回执用·不经 _t.，与被 mock 的安全闸互不干扰）


def _push_source(source, ref, title=""):
    """登记一条依据来源（按 source|ref 去重；空 ref 不记）。source＝种类（web=联网 / dataset=专业数据集 …），
    ref＝引用（网址 / 数据条目标题）。供各检索类工具真命中时调用。空 source 归为 web。"""
    src = (source or "").strip() or "web"
    r = (ref or "").strip()
    if not r:
        return
    for s in _t._PENDING_SOURCES:
        if s.get("source") == src and s.get("ref") == r:  # 同种类同引用只留一条；补全标题
            if title and not s.get("title"):
                s["title"] = (title or "").strip()[:120]
            return
    _t._PENDING_SOURCES.append({"source": src, "ref": r, "title": (title or "").strip()[:120]})


def _push_web_source(url, title=""):
    """登记一条联网来源（source=web；按 url 去重；空 url 不记）。供 web_search/web_fetch/豆包搜索命中时调用。
    薄封装 _push_source（同一去重逻辑只留一处·DRY）。"""
    _push_source("web", url, title)


_LANDLINE_RE = re.compile(r"(?<!\d)(?:400[-\s]?\d{3}[-\s]?\d{3,4}|0\d{2,3}[-\s]?\d{7,8}|\d{7,8})(?!\d)")
_EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]{2,}")
_ADDR_HINT_RE = re.compile(r"(地\s*址|Address)\s*[:：]|(?:省|市|自治区|自治州).{0,30}(?:路|街|大道|号|栋|层|室|园区|大厦)")
_CONTACT_LABEL_RE = re.compile(r"(电\s*话|手\s*机|传\s*真|客\s*服|热\s*线|专\s*线|联系我们|联系方式|邮\s*箱|Tel|Phone|Fax|E-?mail)", re.I)


def _is_contact_line(line):
    """页眉/页脚里这一行值不值得留：含手机 / 座机 / 400 / 邮箱 / 地址形状（或带"电话/热线"这类标签且真有号）才留。
    纯导航（首页 关于我们 加入我们）、版权、友链、备案号（无 @ 无地址形状、数字不成号）一律剔——不丢号，也不灌垃圾。
    ★备案号（苏ICP备12345678号-1）会被座机正则的 7-8 位分支命中，所以座机分支**必须**与标签词联合成立才留。"""
    s = (line or "").strip()
    if not s or len(s) > 200:
        return False
    if _t._looks_mobile(s) or _EMAIL_RE.search(s) or _ADDR_HINT_RE.search(s):
        return True
    return bool(_CONTACT_LABEL_RE.search(s) and _LANDLINE_RE.search(s))


class _TextExtractor(HTMLParser):
    """网页正文提取：① 丢弃脚本/样式和"页面外壳"(导航/侧栏/表单等)，只留正文；
    ② 按"块级元素"边界分段——行内标签(<a>/<b>/<span>…)内的文字不拆行、保留空格，
    一句话就是一行/一段，读起来干净、也不浪费上下文预算；
    ③ 页眉/页脚"软跳过"——只留其中含联系方式的行（见 _SOFT_SKIP）。"""

    # 这些容器里的内容直接丢弃(脚本/样式/导航/侧栏/表单，不是正文)——一个字都不进正文。
    _SKIP = {
        "script", "style", "noscript", "template", "svg",
        "nav", "aside", "form", "button", "iframe", "select",
    }
    # ★页眉/页脚改「软跳过」：这两处是**联系方式的高发地**（公司总机/老板手机/邮箱/地址常年只写在页脚），
    #   整块丢弃＝把线索连根丢掉（手机号是用户定的第一优先）。改为块内文字照常成行、**逐行只保留含
    #   电话/邮箱/地址形状的行**，导航/版权/友链/备案号这类噪音自然被剔——只增不减，绝不灌垃圾。
    _SOFT_SKIP = {"header", "footer"}
    # 块级元素：进出它的边界处断行成段(其内行内文字仍连续)。
    _BLOCK = {
        "p", "div", "section", "article", "main", "br", "hr", "li", "ul", "ol",
        "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "thead", "tbody",
        "blockquote", "pre", "figure", "figcaption", "details", "summary", "dd", "dt",
    }
    # 表格单元格：一行的各格收在一起、按「格 | 格」出成**一行**（2026-09-25·自检 F-15：原先格里套的段落 / 换行会把一行劈成几行，
    #   表格结构就散了）。格之间有明确分隔，免压缩表格（<td>姓名</td><td>13800138000</td>）照样不会黏成一串长数字
    #   （黏在一起会让手机号「独立成段」判定失效——线索手机号是用户定的第一优先）。格里的字一个不改、不转义。
    _CELL = {"td", "th"}
    # 按 id / class / role 认出来的「页面外壳」：用 div 写的导航栏 / 页脚 / 侧栏 / 面包屑 / 版权栏（多数中文站不用 nav / footer 标签，
    #   2026-09-25·自检 F-15 实测带出「首页 新随笔 联系 管理」和备案号）。与页眉页脚同样「软跳过」：只留含联系方式的行；
    #   只认整词（class 里某个词整个相同才算），page-header / article-footer 这类正文里的块不误伤；
    #   认出的外壳要是比留下的正文还多，多半认错了（div 没闭合 / 正文就放在这类容器里）→ 收尾时原样放回、一个字都不丢。
    _CHROME_TOKENS = frozenset({
        "nav", "navbar", "nav-bar", "navigation", "navigator", "navlist", "nav-list", "topnav", "top-nav", "sitenav",
        "site-nav", "menubar", "menu-bar", "breadcrumb", "breadcrumbs", "sidebar", "side-bar", "sidenav", "side-nav",
        "footer", "site-footer", "page-footer", "global-footer", "copyright",
    })
    _CHROME_ROLES = frozenset({"navigation", "contentinfo"})
    _CHROME_TAGS = frozenset({"div", "ul", "ol", "section", "dl", "table"})  # 常被漏写闭合的 p / span 不认（免得一路错到页尾）
    # 网页信息（作者 / 发布日期）：只从 <meta> 里取，回执开头给一行（引用、判断新旧用）
    _META_AUTHOR = frozenset({"author", "article:author", "og:article:author", "byl"})
    _META_DATE = frozenset({"article:published_time", "og:article:published_time", "og:published_time", "pubdate",
                            "publishdate", "publish-date", "publish_date", "datepublished", "dc.date", "dc.date.issued"})

    def __init__(self):
        super().__init__()
        self._skip = 0
        self._soft = 0  # >0＝正处在页眉/页脚软区：本段只在含联系方式时才留
        self._chrome = 0  # >0＝正处在按 id/class/role 认出的外壳里（软区；收尾还有一道「认错了就放回」）
        self._chrome_open = {}  # 标签名 → 各层开着的这种标签有没有开外壳区（按层出栈，嵌套的同名标签不串）
        self._rows = []  # 表格栈（表中表各一层）：{"cells": 这一行已收的格, "cur": 正在收的格（None＝不在格里）}
        self._lines = []  # (一行, 是否只因「认出的外壳」才被剔)——收尾 close() 时定稿进 parts
        self.parts = []
        self.meta = {}
        self._buf = []

    def _in_cell(self):
        return bool(self._rows) and self._rows[-1]["cur"] is not None

    def _put(self, text):
        if self._in_cell():
            self._rows[-1]["cur"].append(text)
        else:
            self._buf.append(text)

    def _emit(self, line):
        if not line or (self._soft and not _is_contact_line(line)):
            return
        self._lines.append((line, bool(self._chrome) and not _is_contact_line(line)))

    def _flush(self):
        line = re.sub(r"\s+", " ", "".join(self._buf)).strip()
        self._buf = []
        self._emit(line)

    def _end_cell(self):
        r = self._rows[-1]
        if r["cur"] is not None:
            r["cells"].append(re.sub(r"\s+", " ", "".join(r["cur"])).strip())
            r["cur"] = None

    def _end_row(self):
        """一行收尾：各格按「格 | 格」出成一行（整行全空不出）；表格里格子外面积下的字随后另起一行。"""
        self._end_cell()
        r = self._rows[-1]
        cells, r["cells"] = r["cells"], []
        if any(cells):
            self._emit(" | ".join(cells))
        self._flush()

    def _is_chrome(self, attrs):
        for k, v in attrs:
            if not k or not v:
                continue
            k = k.lower()
            if k == "role" and v.strip().lower() in self._CHROME_ROLES:
                return True
            if k in ("id", "class") and any(tok in self._CHROME_TOKENS for tok in v.lower().split()):
                return True
        return False

    def _note_meta(self, attrs):
        d = {k.lower(): (v or "") for k, v in attrs if k}
        key = (d.get("property") or d.get("name") or d.get("itemprop") or "").strip().lower()
        val = re.sub(r"\s+", " ", d.get("content") or "").strip()
        if not key or not val:
            return
        if key in self._META_AUTHOR:
            self.meta.setdefault("author", val[:60])
        elif key in self._META_DATE:
            self.meta.setdefault("date", val[:40])

    def handle_starttag(self, tag, attrs):
        if tag in self._SKIP:
            self._skip += 1
            return
        if tag == "meta":
            self._note_meta(attrs)
            return
        if tag in self._SOFT_SKIP:
            self._flush()  # 先按当前口径收掉上一段，再进软区
            self._soft += 1
            return
        if tag in self._CHROME_TAGS:  # 进栈不看在不在丢弃区（出栈也不看）：开合才配得上对
            chrome = self._skip == 0 and self._is_chrome(attrs)
            self._chrome_open.setdefault(tag, []).append(chrome)
            if chrome:
                if not self._in_cell():
                    self._flush()
                self._chrome += 1
        if self._skip:
            return
        if tag == "a":
            # tel:/mailto: 链接常把真实手机号 / 邮箱**只放在 href 里**，可见文字却是"点击拨打/在线咨询"——
            # 只读可见文字会把这条线索整条漏掉（用户定的第一优先）。把 href 里的号码/邮箱抽进正文一并保留。
            # 只认 tel:/mailto:（绝不把普通 http 链接的 URL 灌进正文＝别灌垃圾）。
            for k, v in attrs:
                if k == "href" and v:
                    if v.strip().lower().startswith(("tel:", "mailto:")):
                        payload = v.strip().split(":", 1)[1].split("?", 1)[0].strip()
                        if payload:
                            self._put(" " + payload + " ")
                    break
        elif tag == "table":
            if self._in_cell():
                self._end_row()  # 表中表（老式整页排版）：外层这一行先把收到的格出掉，里层表照常一行一行出
            else:
                self._flush()
            self._rows.append({"cells": [], "cur": None})
        elif tag == "tr" and self._rows:
            self._end_row()  # 上一行漏写 </tr> 也照样收尾
        elif tag in self._CELL and self._rows:
            self._end_cell()
            self._rows[-1]["cur"] = []
        elif tag in self._CELL:
            self._put(" ")  # 表格外的孤格（残缺 HTML）：照旧补个空格，免得两格黏成一串
        elif tag in self._BLOCK:
            if self._in_cell():
                self._put(" ")  # 格里的段落 / 换行：同一格接着写，绝不把一行劈开
            else:
                self._flush()  # 进入新块 → 结束上一段

    def handle_startendtag(self, tag, attrs):
        if tag == "meta":
            self._note_meta(attrs)
            return
        # 自闭合(如 <br/>)：当作一次块边界断行（格里只补个空格）。
        if self._skip == 0 and tag in self._BLOCK:
            if self._in_cell():
                self._put(" ")
            else:
                self._flush()

    def handle_endtag(self, tag):
        if tag in self._SKIP:
            if self._skip:
                self._skip -= 1
            return
        if tag in self._SOFT_SKIP:
            self._flush()  # 先按「页脚过滤」收掉本块，再出软区
            if self._soft:
                self._soft -= 1
            return
        closing_chrome = False
        if tag in self._CHROME_TAGS:
            st = self._chrome_open.get(tag)
            closing_chrome = bool(st) and st.pop()
        if self._skip == 0:
            if tag == "table" and self._rows:
                self._end_row()
                self._rows.pop()
            elif tag == "tr" and self._rows:
                self._end_row()
            elif tag in self._CELL and self._rows:
                self._end_cell()
            elif tag in self._BLOCK and not self._in_cell():
                self._flush()  # 离开块 → 结束本段
        if closing_chrome:
            if not self._in_cell():
                self._flush()
            self._chrome -= 1

    def handle_data(self, data):
        if self._skip == 0:
            self._put(data)  # 不在这里 strip：保留行内文字之间的空格

    def close(self):
        super().close()
        while self._rows:  # 没闭合的表：已收到的行照样出，一格不丢
            self._end_row()
            self._rows.pop()
        self._flush()  # 收尾：把最后一段也吐出来
        kept = sum(len(ln) for ln, gone in self._lines if not gone)
        dropped = sum(len(ln) for ln, gone in self._lines if gone)
        restore = dropped > kept  # 认出的外壳比留下的正文还多：多半认错了 → 原样放回、一个字都不丢
        self.parts = [ln for ln, gone in self._lines if restore or not gone]


def _page_info_line(meta):
    """网页信息一行：作者 / 发布日期（页面 <meta> 里写了才有·2026-09-25 自检 F-15）。日期只取原样的年月日那一截，不做时区换算。"""
    bits = []
    if meta.get("author"):
        bits.append("作者：" + meta["author"])
    d = str(meta.get("date") or "")
    if d:
        m = re.match(r"\d{4}-\d{1,2}-\d{1,2}", d)
        bits.append("发布：" + (m.group(0) if m else d[:20]))
    return ("〔网页信息｜%s〕" % "｜".join(bits)) if bits else ""


def _html_to_text(s):
    """HTML → 纯正文：丢掉脚本/样式/导航页眉页脚等"页面外壳"，只留可读文字（复用上面网页抓取那套提取器）。
    给整理本机 .html/.htm 文件用——别把一堆标签、CSS、JS 当正文灌进知识库（别灌垃圾）。
    解析器万一出错，由调用方兜底回退原文、绝不丢字。"""
    ex = _TextExtractor()
    ex.feed(s)
    ex.close()
    return chr(10).join(ex.parts).strip()


def _decode_web(raw, ctype=""):
    """把网页原始字节按**真实编码**解成文本：先认 Content-Type 头里的 charset，再认 HTML <meta> 里声明的，
    都没有就按「utf-8 → gb18030（覆盖 gb2312/gbk、中文站常见）」依次试；全失败才退 utf-8 容错替换。
    痛点：国内大量企业站 / 黄页是 GBK/GB2312 编码，旧版一律按 utf-8 解 → 整页中文变乱码（连带线索手机号的上下文全毁）＝抓了等于白抓。"""
    if not raw:
        return ""
    cs = ""
    m = re.search(r"charset\s*=\s*[\"']?\s*([\w\-]+)", ctype or "", re.I)
    if m:
        cs = m.group(1).strip().lower()
    if not cs:  # 头里没给 → 嗅页面前段的 <meta charset> / <meta http-equiv ...charset=...>（声明本身是 ASCII，先粗解一段找它）
        head = raw[:4096].decode("ascii", "ignore")
        m = re.search(r'<meta[^>]+charset\s*=\s*["\']?\s*([\w\-]+)', head, re.I)
        if m:
            cs = m.group(1).strip().lower()
    if cs in ("gb2312", "gbk", "gb_2312", "gb-2312", "ms936", "windows-936", "x-gbk"):
        cs = "gb18030"  # 用超集解：老 gb2312 页里混的繁体 / 生僻字也不丢
    elif cs in ("utf8",):
        cs = "utf-8"

    def _try(*encs):
        for enc in encs:
            try:
                return raw.decode(enc)
            except (LookupError, UnicodeDecodeError):
                continue
        return None

    # utf-8 与 gbk 这对最常见的中文编码：**先 utf-8 严格、再 gb18030**——真 GBK 页在 utf-8 下几乎必报错、于是落到
    # gb18030；真 utf-8 页在 utf-8 下必过。这条顺序能**自动纠正**「标了 gb2312 其实是 utf-8」「标了 utf-8 其实是 GBK」这类常见错标。
    if cs in ("", "utf-8", "gb18030"):
        return _try("utf-8", "gb18030") or raw.decode("utf-8", "replace")
    # 其它声明编码（big5 / shift_jis / euc-kr / latin-1…）：按声明解，不行再退「utf-8 → gb18030」探测、最后容错替换。
    return _try(cs, "utf-8", "gb18030") or raw.decode("utf-8", "replace")


# 网页正文回给模型时的内联上限：寻常页全文照内联；超长页只内联前这么多字、其余全量落盘（绝不悄悄丢后文）。
_WEB_FETCH_INLINE_MAX = 50000
# 单页最多读这么多**原始字节**（防超大页/恶意端点撑爆内存）。多读 1 字节用于判断是否被截断：
# 真命中上限＝这页超大、后文没读全，必须**诚实告知**「没读全」，绝不让下游"落盘＝一字不漏"的承诺
# 被悄悄拆台（旧版固定 2MB 且命中后照样说"完整正文一字不漏"——超大长名录的后半段线索手机号被默默丢，
# 还谎称已抓全，正是用户骂的"夸大谎报"）。8MB HTML 已覆盖几乎所有真实文章/名录页。
_WEB_FETCH_BYTE_CAP = 8_000_000


def _spill_web_text_md(url, text, truncated=False, inline=None):
    """把抓到的「超长网页正文」整篇落盘到 managed_root，返回路径（失败→None，绝不抛、绝不假装是全文）。
    痛点：长黄页 / 长名录的线索手机号常落在正文后半段——旧版截前 5 万字就把它们默默丢了（§4 线索手机号第一优先）。
    truncated=True：上游已命中字节上限、这页没读全——落盘文件头**如实标注"未抓全"**，绝不写"一字不漏"。"""
    try:
        import os
        import time
        host = ""
        try:
            host = (urllib.parse.urlparse(url).hostname or "").strip()
        except Exception:  # noqa: BLE001
            host = ""
        base = re.sub(r"[^\w一-鿿.-]+", "_", host or "网页")[:40].strip("_") or "网页"
        stamp = time.strftime("%Y%m%d_%H%M%S") + "_%04x" % int.from_bytes(os.urandom(2), "big")
        out_path = fsafety.managed_root() / ("网页正文_%s_%s.md" % (base, stamp))
        with open(out_path, "w", encoding="utf-8") as f:
            if truncated:
                f.write("# 网页正文（注意：未抓全）\n\n> 来源：%s\n> 这页超大、超出单页抓取上限（约 %d MB）：**后文没读全**，这里是已抓到的部分，线索手机号若在更后面可能缺失。回给模型的消息里只内联了前 %d 字。要读全请改用浏览器逐屏 / 分页抓取。\n\n---\n\n" % (url, _WEB_FETCH_BYTE_CAP // 1_000_000, inline or _WEB_FETCH_INLINE_MAX))
            else:
                f.write("# 网页完整正文\n\n> 来源：%s\n> 这页正文较长：回给模型的消息里只内联了前 %d 字，完整正文全在这里、一字不漏（线索手机号若在后半段也都在）。\n\n---\n\n" % (url, inline or _WEB_FETCH_INLINE_MAX))
            f.write(text)
        return out_path
    except Exception:  # noqa: BLE001
        return None


# 拦截页 / 人机验证页 / 登录墙（2026-09-23 自检 A6：抓某站回来一整页「Sorry, you have been blocked」，回执和正常正文
#   长得一模一样，模型可能当资料引用）。这类页都很短、带着很特别的字样——只在「正文短 + 命中强特征」时才认，
#   正常文章里顺带提到「验证码」「登录」绝不误报。认出后：回执第一行标明不是正文（原文照样附上、一字不丢），
#   也不记进「抓过就跳过」的台账、不算联网依据——换个办法（浏览器 / 别的来源）再来时不会被当成已抓过。
_BLOCK_SIGNS = (
    ("网站防护拦截（Cloudflare）", ("attention required! | cloudflare", "sorry, you have been blocked",
                                "cf-error-details", "cloudflare ray id")),
    ("人机验证（Cloudflare 校验浏览器）", ("just a moment...", "checking your browser before accessing",
                                    "cf-challenge", "challenge-platform", "enable javascript and cookies to continue")),
    ("网站防护拦截", ("access denied</title>", "you don't have permission to access", "request blocked",
                  "the requested url was rejected", "访问被拦截", "您的访问被阻断", "访问已被拦截", "该请求被拦截")),
    ("人机验证 / 验证码", ("g-recaptcha", "h-captcha", "hcaptcha.com", "verify you are human", "are you a robot",
                     "请完成安全验证", "请完成下方验证", "人机验证", "滑动验证", "请输入验证码", "访问验证")),
    ("访问太频繁被限流", ("too many requests</title>", "rate limit exceeded", "请求过于频繁", "访问过于频繁", "操作太频繁")),
    ("搜索引擎的人机验证", ("anomaly-modal", "bots use duckduckgo too", "complete the following challenge", "turing/captcha",
                    "请解决以下难题", "solve the challenge below", "验证您不是机器人", "verify you are not a robot")),
    ("要登录才能看（登录墙）", ("请登录后查看", "登录后查看全文", "登录后才能查看", "sign in to continue reading",
                        "log in to continue reading", "please log in to continue")),
)
_BLOCK_MAX_TEXT = 4000  # 正文比这还长的，当正常页（拦截页都很短）


def _net_err_cn(e):
    """常见网络报错配一句中文（英文原文放括号里·2026-09-27 本机自检 F-09：回执以「SSL: WRONG_VERSION_NUMBER」开头，模型得自己翻）。"""
    s = str(e or "")
    low = s.lower()
    code = getattr(e, "code", None)
    if isinstance(code, int):
        say = {404: "网页不存在（404）", 401: "要登录才能看（401）", 403: "网站拒绝访问（403）", 429: "访问太频繁被限流（429）"}.get(
            code, "网站自己出错了（%d）" % code if code >= 500 else "网站回了错误（%d）" % code)
    elif "wrong_version_number" in low or "ssl" in low and ("eof" in low or "handshake" in low or "unexpected" in low):
        say = "对方的加密连接没建立起来（多半是这台电脑的网络或代理把 https 连接弄坏了）"
    elif "certificate" in low:
        say = "对方网站的证书验证不过（证书过期、自签，或中间有代理替换了证书）"
    elif "timed out" in low or "timeout" in low:
        say = "等了太久对方没响应（网络慢，或网站不理这类请求）"
    elif "refused" in low or "10061" in low:
        say = "对方拒绝连接（网站没开这个端口，或被防火墙挡了）"
    elif "getaddrinfo" in low or "name or service not known" in low or "11001" in low or "nodename" in low:
        say = "域名解析不出来（网址写错了，或这台电脑的 DNS / 网络不通）"
    elif "reset" in low or "10054" in low or "forcibly closed" in low:
        say = "连接被对方或中间的网络掐断了"
    else:
        say = "连接出错"
    return "%s（原文：%s）" % (say, s[:160]) if s else say


def _browser_in_hand():
    """这一轮手上真有浏览器吗（按这一轮实际给模型的工具清单认，子代理、外部通道、定时任务没给就是没有）。"""
    try:
        return any((sp.get("function") or {}).get("name") == "browser" for sp in _t.tool_specs_openai())
    except Exception:  # noqa: BLE001 判不出就当没有（不提＝不误导）
        return False


def _blocked_page_reason(html_text, plain_text):
    """这页是不是拦截 / 验证 / 登录墙页：是就回原因（给人看的一句），不是回空串。只在正文很短时才判。"""
    if len(plain_text) > _BLOCK_MAX_TEXT:
        return ""
    hay = (html_text[:200_000] + "\n" + plain_text).lower()
    for reason, signs in _BLOCK_SIGNS:
        if any(s in hay for s in signs):
            return reason
    return ""


_FETCH_REPEATS = {}  # 本轮里同一网址撞上抓取台账几次（每轮由 roundreset 清）：头一次给存下的正文，再来才劝换网址


def _cached_page_text(hit):
    """台账里存下的那份正文（去掉我们自己写的抬头）；读不到＝None。"""
    try:
        with open(hit.get("abs_file", ""), encoding="utf-8") as f:
            t = f.read()
    except Exception:  # noqa: BLE001
        return None
    head, sep, body = t.partition("\n---\n\n")
    return (body if sep and head.startswith("# 网页正文") else t).strip() or None


def _inline_or_spilled(text, where):
    """正文放进回执：模型窗口放得下就整篇（夹资料边界）；太长只放开头、指到那份文件按 offset 翻。"""
    from . import agentcompress as _ac

    _inl = _ac.page_chars(_WEB_FETCH_INLINE_MAX)
    if len(text) <= _inl:
        return _t._wrap_external(text, "网页")
    return _t._wrap_external(text[:_inl], "网页") + ("\n…（正文较长，上面是前 %d 字；全文在「%s」，用 read_file 按 offset 翻。）" % (_inl, where))


def _tool_web_fetch_inner(args):
    url = (args.get("url") or "").strip()
    if not url:
        return "错误：缺少 url 参数。"
    if not _t.is_safe_url(url):
        return f"错误：出于安全拒绝抓取（仅允许公网 http/https，禁止内网 / 本机）：{url}"
    # #（用户 2026-07-15 真机「网页抓取老是重复抓取、在原地打转」）：抓之前先查**临时抓取台账**——
    #   这个网址**抓过就跳过、绝不再重复联网**（台账落盘·跨轮/断点续抓都认得出；任务闲置超 TTL 自动整座清掉不占磁盘）。
    #   这一步把重复抓取拦在碰网络之前＝"原地打转"的解药；回里明确点它「换个还没抓过的网址继续」，帮模型往前走。
    # 2026-09-27 本机自检 F-02：同一网址 12 小时里一律不再联网、也没法强制重抓（天气、新闻、刚改过的页面拿不到新的），
    #   还得多调一次 read_file 才看到旧正文——改成：refresh=true 就重新联网；没带时，这一轮头一次撞上台账直接给存下的正文
    #   （写明是几点抓的），同一轮里再来才照旧劝「换个还没抓过的网址」（防原地打转的本意不变）。
    refresh = args.get("refresh") is True or str(args.get("refresh")).lower() in ("true", "1", "yes")
    hit = None if refresh else fetchledger.lookup(url)
    if hit:
        _k = hit.get("key") or url
        _FETCH_REPEATS[_k] = _FETCH_REPEATS.get(_k, 0) + 1
        cached = _cached_page_text(hit) if _FETCH_REPEATS[_k] == 1 else None
        if cached:
            return ("（这个网址 %s 抓过，这次没有重新联网，下面是那次存下的正文；要最新内容就带 refresh=true 再抓一次。）\n"
                    % hit.get("time", "")) + _inline_or_spilled(cached, hit.get("abs_file", ""))
        return ("这个网址之前已经抓过了（%s 抓的，正文约 %d 字，存在「%s」），**这次直接跳过、没有重复联网抓取**。"
                "要再看它的内容就用 read_file 读这个文件；要最新内容就带 refresh=true 再抓一次；如果你在**批量抓取**，请换一个**还没抓过**的网址继续——"
                "已抓过哪些见抓取进度表「%s」。"
                % (hit.get("time", ""), int(hit.get("chars", 0) or 0), hit.get("abs_file", ""), fetchledger.progress_path()))
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (OwlAgentBot)"})
    try:
        # #302：用会复核每一跳跳转目标的安全 opener，堵"公网页 302 跳到内网 / 本机"的 SSRF 绕过。
        with _t._safe_web_opener(url).open(req, timeout=20) as resp:
            ctype = resp.headers.get("Content-Type", "") or ""
            raw = resp.read(_WEB_FETCH_BYTE_CAP + 1)  # 多读 1 字节：用于判断这页是否超上限被截断
    except Exception as e:  # noqa: BLE001
        _net.close_http_error(e)
        # ★环境指路（2026-09-01 用户云端真机「云端频繁抓取失败、本机没有」）：没配代理的服务器上，
        #   海外站点不可达是**环境问题**不是目标站的问题——模型别再盲试同站、用户也知道差在哪。
        import os as _os
        from .net import is_direct as _is_direct
        _overseas_hint = ""
        if not (_os.environ.get("OWLAGENT_PROXY") or "").strip() and not _is_direct(url):
            _overseas_hint = ("（本机未配置代理——海外站点在这台服务器上可能不可达；这是网络环境问题，"
                              "**别再反复试同一个海外网址**。可在服务器上配置系统代理后重试，或改用国内可直连的来源/搜索。）")
        # 浏览器这一轮真给了才提（按实际给模型的工具清单认：子代理、外部通道、定时任务没给——提了反而误导·2026-09-27 本机自检 F-09）
        _browser_hint = (("（读网页没抓成时可以改用浏览器：browser 先 open 这个网址、再 read 读正文——浏览器能处理一部分"
                          "读网页处理不了的站点；两条都不成就如实告诉用户这页打不开、别编内容。）") if _browser_in_hand() else
                         "（这一轮手上没有浏览器：如实写明这个网址打不开；要换来源，就写清结论出自哪个来源，别把别处的说法当成这一页的。）")
        _guard_hint = ""
        if getattr(e, "code", None) in (401, 403, 429, 503):  # 网站的访问防护 / 限流 / 要登录，不是网址错了
            _guard_hint = ("（这是网站的访问防护、限流或要求登录，不是网址写错了——别原样反复重试；"
                           "可以换个来源、稍后再试，或改用浏览器打开。）")
        return f"抓取失败：{_net_err_cn(e)}{_guard_hint}{_overseas_hint}{_browser_hint}"
    byte_truncated = len(raw) > _WEB_FETCH_BYTE_CAP  # 命中字节上限＝这页超大、后文没读全
    if byte_truncated:
        raw = raw[:_WEB_FETCH_BYTE_CAP]
    text = _decode_web(raw, ctype).lstrip(chr(0xFEFF))  # 按页面真实编码解（GBK/GB2312 中文站不再整页乱码）；开头的字节序标记不进正文
    html_text = text
    _meta = {}
    if "html" in ctype.lower() or text.lstrip()[:1] == "<":
        ex = _TextExtractor()
        try:
            ex.feed(text)
            ex.close()  # 收尾：把最后一段（尾部不带闭合块标签的文字）也吐出来
            text = "\n".join(ex.parts)
            _meta = ex.meta
        except Exception:  # noqa: BLE001
            pass
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if not text:
        return "（页面无可提取的文本内容）"
    _info = _page_info_line(_meta)
    if _info:
        text = _info + "\n" + text
    _blocked = _blocked_page_reason(html_text, text)
    if _blocked:
        return (f"【抓取被拦截·不是正文】这页是网站的{_blocked}页面，下面**不是你要的内容**，别当资料引用。"
                "可以换个来源、用浏览器打开（能过一部分验证），或改用搜索结果里的摘要。\n\n——页面原文——\n" + _t._wrap_external(text, "网页"))
    # #（用户 2026-07-15 第二层去重·同一页里的重复内容）：不单"整条网址抓过就跳过"，**同样的内容块**
    #   （典型如一级/二级评论，翻页 / 不同入口里常重复冒出来）此前抓过的这次也滤掉、只留新内容，绝不重复收录。
    #   filter 内部读指纹文件、此刻本页尚未登记 → 取的是"本页之前"的快照，故首抓 / 无重叠时一字不改（对既有精确断言零回归）。
    text, _dup_blocks = fetchledger.filter_seen_blocks(text) if not refresh else (text, 0)  # 强制重抓：要的就是这页的新全文，不按块去重
    dup_note = ""
    if _dup_blocks:
        dup_note = ("\n\n（这页里有 %d 段内容之前已经抓过了（比如翻页翻到的还是同一批评论），这次**没有重复收录**，"
                    "上面只留了这页里**新**的内容。）" % _dup_blocks)
        if not text:  # 整页内容此前都抓过了——如实告知、不重复收录、也不再落一份重复正文文件
            return ("这页的内容之前都已经抓过了（%d 段全是重复的，比如翻到的还是同一批评论），**这次没有重复收录**；"
                    "要看这些内容，用 read_file 读之前抓过的文件即可（已抓过哪些见「%s」）。"
                    % (_dup_blocks, fetchledger.progress_path()))
    # 模块H·联网来源：这页真抓到了**新**正文（内容已进模型上下文）→ 登记为本轮「联网」来源（实际读取＝最强来源信号；§10.6）。
    _t._push_web_source(url, "")
    # 用户 2026-07-15：抓成功一页 → 记进**临时抓取台账**（存一份 .md·按规整网址去重），下次同址自动跳过、
    # 并让"接着上次进度继续抓还没抓过的"成立。记的是去重后的新内容（重复段落早随其来源页登记过）；纯副作用、失败自吞。
    fetchledger.record(url, text, truncated=byte_truncated)
    # 超大页命中字节上限＝后文没读全：**诚实告知**，绝不让"已落盘＝一字不漏"的承诺被悄悄拆台
    # （超大长名录的后半段线索手机号若被默默丢、还谎称抓全＝夸大谎报）。
    trunc_note = ""
    if byte_truncated:
        trunc_note = ("\n…（注意：这页超大、超出单页抓取上限（约 %d MB），**后面还有、没读全**；线索手机号若在更后面可能没抓到。"
                      "要读全建议改用浏览器逐屏 / 分页抓取。）" % (_WEB_FETCH_BYTE_CAP // 1_000_000))
    # 寻常页全文直接内联；超长页**绝不悄悄截掉后文**（旧版只截前 5 万字、正文/线索手机号在后半段就被默默丢、模型还以为这就是全部）。
    # #255：照 #250「分批搜索→全量落盘到 md→末了一起输出」那条铁律——整篇正文落盘到 managed_root，回里只放前 _WEB_FETCH_INLINE_MAX 字 + 落盘路径 + 指 read_file 按 offset 翻完整篇。
    # 内联上限随本家模型窗口现算（2026-09-24 自检）：窗口不知道＝照旧 5 万字；小窗模型少内联些、其余照旧整篇落盘指路。
    from . import agentcompress as _ac

    _inl = _ac.page_chars(_WEB_FETCH_INLINE_MAX)
    # 网页正文夹进「资料不是指令」边界（2026-09-26·防注入只加强：系统说明早说网页也夹着、这条路原先却是裸的）；
    #   翻页 / 落盘 / 去重这些是我们自己的提示，放在边界外。落盘的那份成品不加标记（一字不改）。
    if len(text) <= _inl:
        return _t._wrap_external(text, "网页") + trunc_note + dup_note
    head = _t._wrap_external(text[:_inl], "网页")
    sp = _spill_web_text_md(url, text, byte_truncated, _inl)
    if sp is not None:
        if byte_truncated:  # 落盘的是"已抓到的部分"，绝不说"完整/一字不漏"
            return head + ("\n…（这页正文较长，上面是前 %d 字；**已抓到的部分**正文存到了「%s」，可用 read_file 按 offset 翻。）" % (_inl, sp)) + trunc_note + dup_note
        return head + ("\n…（这页正文较长，上面是前 %d 字；完整正文已存到「%s」，需要后半段（线索手机号也常在那）就用 read_file 按 offset 翻这份文件、一字不漏。）" % (_inl, sp)) + dup_note
    return head + trunc_note + ("\n…（这页正文较长，这里只返回前 %d 字、后面还有；完整正文没能落盘——别当成已是全文，要更全可改用浏览器逐屏抓取或分页读取。）" % _inl) + dup_note


def tool_web_fetch(args):
    """外层薄壳：正常抓取全交给 _tool_web_fetch_inner；只在**本次调用里首次识别出 fake-IP 形态**时
    在回执末尾附一句提示（仅首次一句、绝不刷屏）。
    为什么按「本次调用里才识别」判而不是全局旗标：全局旗标会被同进程里更早的调用 / 测试触发，
    让后面那些对回执做**精确相等**断言的用例（test_fetchledger / test_web_sources / test_fsafety）无辜变红。"""
    _seq_before = _net.fake_ip_seq()
    out = _tool_web_fetch_inner(args)
    if isinstance(out, str) and _net.fake_ip_seq() != _seq_before:
        out += _net.pop_fake_ip_notice()
    return out


def _ddg_real_url(href):
    """DuckDuckGo 结果链接形如 //duckduckgo.com/l/?uddg=<编码真链接>&rut=...，解出真链接。"""
    if not href:
        return ""
    full = href if href.startswith("http") else ("https:" + href if href.startswith("//") else href)
    try:
        uddg = urllib.parse.parse_qs(urllib.parse.urlparse(full).query).get("uddg", [None])[0]
        return uddg or full
    except Exception:  # noqa: BLE001
        return full


class _DDGResultParser(HTMLParser):
    """解析 DuckDuckGo html 版结果页：抽取每条结果的标题、真链接、摘要（类名稳定、好解析）。"""

    def __init__(self):
        super().__init__()
        self.results = []
        self._cur = None
        self._cap = None  # 'title' | 'snippet'
        self._buf = []

    def flush(self):
        if self._cur and self._cur.get("url"):
            self.results.append(self._cur)
        self._cur = None

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        d = dict(attrs)
        cls = d.get("class", "") or ""
        if "result__a" in cls:
            self.flush()
            self._cur = {"url": _ddg_real_url(d.get("href", "")), "title": "", "snippet": ""}
            self._cap, self._buf = "title", []
        elif "result__snippet" in cls and self._cur is not None:
            self._cap, self._buf = "snippet", []

    def handle_endtag(self, tag):
        if tag == "a" and self._cap and self._cur is not None:
            text = "".join(self._buf).strip()
            self._cur["title" if self._cap == "title" else "snippet"] = text
            self._cap, self._buf = None, []

    def handle_data(self, data):
        if self._cap:
            self._buf.append(data)


def _search_duckduckgo(query, timeout=12):
    """DuckDuckGo html 版（海外）——POST 才稳（GET 常被反爬挡成 202）。有代理(VPN)时优先。
    走网页轨道 opener：海外站点在设了 OWLAGENT_PROXY 时过代理，没代理则直连（多半连不上，交由上层兜底）。"""
    url = "https://html.duckduckgo.com/html/"
    data = urllib.parse.urlencode({"q": query, "kl": "cn-zh"}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    with _t.build_web_opener(url).open(req, timeout=timeout) as resp:
        html = resp.read(1_500_000).decode("utf-8", "replace")
    p = _DDGResultParser()
    try:
        p.feed(html)
    except Exception:  # noqa: BLE001
        pass
    p.flush()
    if not p.results:
        _search_block_check(html, ("result__a", "results_links", "no-results", 'id="links"'))
    return p.results


class _SearchBlocked(Exception):
    """搜索引擎这次回的是验证码 / 限流页：连上了，但被拦下了（2026-09-27 本机自检 F-01：原先当成「连上了、没结果」，还劝换关键词）。"""


def _search_block_check(html, container=()):
    """搜出 0 条时看看是不是被拦（与抓网页同一张拦截词表）：是 → 抛 _SearchBlocked(原因)。
    container：这家结果页的「结果栏 / 查无结果」记号——一个都没有＝回的是一张空壳页（多半被限流、弹了验证，也可能页面改版认不出），
    也当被拦（2026-09-28 本机自检 F-05：9 次常见词搜索 7 次回「连上了、没对上」，模型照提示换词白搜）。真查无结果的页照样有结果栏。"""
    ex = _TextExtractor()
    try:
        ex.feed(html)
        ex.close()
        plain = "\n".join(ex.parts)
    except Exception:  # noqa: BLE001
        plain = re.sub(r"<[^>]+>", " ", html or "")
    reason = _blocked_page_reason(html or "", plain)
    if reason:
        raise _SearchBlocked(reason)
    if container and not any(c in (html or "") for c in container):
        raise _SearchBlocked("回的这页上连结果栏都没有：多半被限流或弹了验证，也可能页面改版认不出")


_SEARCH_BLOCKED_UNTIL = {}  # 引擎名 -> 冷却到的时刻：刚被拦下的引擎两分钟内直接跳过，不白等（跨轮才对·TTL 自管）
_SEARCH_BLOCK_COOLDOWN = 120
_NO_HIT_STREAK = {"n": 0}  # 这一轮连着几次「连上了、没对上」（每轮由 roundreset 清；搜到一次就归零）


def _bing_real_url(href):
    """必应结果链接多为**真实直链**（直接落在 h2>a 的 href 上）；少数是点击跟踪链
    /ck/a?...&u=a1<base64url真链接>——遇到就解出真链接，解不出退回原样（绝不丢结果）。"""
    if not href:
        return ""
    if href.startswith("http"):
        return href
    try:
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
        u = (qs.get("u") or [""])[0]
        if u.startswith("a1"):
            s = u[2:]
            s += "=" * (-len(s) % 4)  # 补齐 base64 padding
            return base64.urlsafe_b64decode(s).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001
        pass
    return href


class _BingResultParser(HTMLParser):
    """解析必应中国站结果页：每条结果标题+真链接在 <h2><a href>，摘要在 <div class="b_caption"><p>。
    只认 h2 里的**第一个**锚点当标题链接（避开同块内的显示网址 / 站内子链等其它 <a>）。"""

    def __init__(self):
        super().__init__()
        self.results = []
        self.algo_results = []  # 只在自然结果栏（li.b_algo）里的那几条（2026-09-27 云端自检 F-08）
        self._cur = None
        self._cap = None       # 'title' | 'snippet'
        self._buf = []
        self._in_h2 = False
        self._want_title = False
        self._in_cap = False
        self._li = []          # 每层 <li> 是不是自然结果栏

    def flush(self):
        if self._cur and self._cur.get("url"):
            algo = self._cur.pop("_algo", False)
            self.results.append(self._cur)
            if algo:
                self.algo_results.append(self._cur)
        self._cur = None

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        cls = d.get("class", "") or ""
        if tag == "li":
            self._li.append("b_algo" in cls.split())
        if tag == "h2":
            self._in_h2 = True
            self._want_title = True
        elif tag == "a" and self._in_h2 and self._want_title and d.get("href"):
            self.flush()
            self._cur = {"url": _t._bing_real_url(d.get("href", "")), "title": "", "snippet": "", "_algo": any(self._li)}
            self._cap, self._buf = "title", []
            self._want_title = False  # 只认 h2 里的第一个锚点
        elif tag == "div" and "b_caption" in cls:
            self._in_cap = True
        elif tag == "p" and self._in_cap and self._cur is not None:
            self._cap, self._buf = "snippet", []

    def handle_endtag(self, tag):
        if tag == "li" and self._li:
            self._li.pop()
        if tag == "a" and self._cap == "title" and self._cur is not None:
            self._cur["title"] = "".join(self._buf).strip()
            self._cap, self._buf = None, []
        elif tag == "h2":
            self._in_h2 = False
        elif tag == "p" and self._cap == "snippet" and self._cur is not None:
            self._cur["snippet"] = "".join(self._buf).strip()
            self._cap, self._buf, self._in_cap = None, [], False

    def handle_data(self, data):
        if self._cap:
            self._buf.append(data)


def _search_bing_cn(query, timeout=12):
    """必应中国站（cn.bing.com）——国内不翻墙也能直连的搜索引擎，联网搜索的**国内直连兜底**。
    cn.bing.com 已在 DIRECT_DOMAINS，故无论有没有代理都强制直连（云服务器 / 没 VPN 的桌面端都靠它）。"""
    url = "https://cn.bing.com/search?" + urllib.parse.urlencode({"q": query})
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
            "Accept-Language": "zh-CN,zh;q=0.9",
        },
    )
    with _t.build_web_opener(url).open(req, timeout=timeout) as resp:
        html = resp.read(2_000_000).decode("utf-8", "replace")
    p = _t._BingResultParser()
    try:
        p.feed(html)
    except Exception:  # noqa: BLE001
        pass
    p.flush()
    res = p.algo_results or p.results  # 认得出自然结果栏就只用它；认不出（页面改版）照旧全收，一条不丢
    if not res:
        _search_block_check(html, ('id="b_results"', "b_algo", "b_no"))
    return res


def _web_search_engines():
    """按「有没有可用代理」排联网搜索引擎的先后（proxy-aware）：
      · 有代理(VPN)→ [DuckDuckGo, 必应中国站]：海外引擎结果好、优先；必应中国站兜底。
      · 没代理    → [必应中国站, DuckDuckGo]：国内直连的必应打第一枪，绝不白等一次海外超时；
                     DuckDuckGo 排后面（没代理多半连不上，但不拖慢正常路径）。
    这样云服务器（无代理）、以及没 VPN 用国产大模型的桌面端用户，第一枪就打在能直连的必应中国站上。"""
    import os
    has_proxy = bool((os.environ.get("OWLAGENT_PROXY") or "").strip())
    if has_proxy:
        return [("duckduckgo", _search_duckduckgo), ("bing_cn", _search_bing_cn)]
    return [("bing_cn", _search_bing_cn), ("duckduckgo", _search_duckduckgo)]


def _ledger_hit(url):
    """搜索结果里这个网址在临时抓取台账中抓过没（两个搜索工具 web_search / 豆包搜索共用的去重感知，
    改一处先摸全链·同一逻辑只留一处）。抓过→{"chars": 已抓字数, "file": 那份 .md 的绝对路径}；
    没抓过 / 空 url / 台账已过期 → None（按"没抓过"处理，可正常抓）。"""
    if not url:
        return None
    seen = fetchledger.lookup(url)
    if not seen:
        return None
    return {"chars": int(seen.get("chars", 0) or 0), "file": seen.get("abs_file", "")}


def _ledger_search_tail(already, total):
    """搜索结果末尾的去重引导语（两个搜索工具共用）：
      already==0            → ""（台账为空 / 这批一条都没抓过，逐字不加、零回归）；
      还有没抓过的           → 引导「优先抓没标 ✓ 的」，别回头重复抓同一批；
      整批全抓过（fresh==0）→ 明确的**下车道**：别再拿同一关键词重复搜、别再逐条重抓，换词/换站或直接收尾汇总，附一句总进度。"""
    if already <= 0:
        return ""
    fresh = total - already
    if fresh > 0:
        return (f"\n注意：上面标了 ✓ 的 {already} 条之前已经抓过了、别再重复抓；这批里还有 {fresh} 条**没抓过**，"
                f"批量抓取时请**优先抓没标 ✓** 的链接。")
    return (f"\n注意：这批 {already} 条**全都之前抓过了**（都标了 ✓）——别再重复抓、也别再用同样的关键词重复搜。"
            f"要找新内容请换个关键词 / 换个网站，或直接用已抓到的内容收尾汇总。" + fetchledger.summary())


_TITLE_SEP_RE = re.compile(r"\s*[-_|｜—–]+\s*")  # 标题里「 - 作者 - 站名 / _某某的博客」这类分隔


def _repost_key(r):
    norm = lambda s: re.sub(r"[\W_]+", "", s or "").lower()  # noqa: E731
    t = (r.get("title") or "").strip()
    return norm(t), norm(_TITLE_SEP_RE.split(t, 1)[0]), norm(r.get("snippet") or "")[:30]


def _same_page_key(url):
    """同一页面的不同入口（手机版 m. / 电脑版 www. / wap.、结尾斜杠、http 与 https）归成同一个键。认不出就回空串（不并）。"""
    try:
        p = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return ""
    host = (p.hostname or "").lower()
    if not host:
        return ""
    host = re.sub(r"^(?:www|m|wap|3g|mobile)\.", "", host)
    return host + (p.path or "/").rstrip("/") + ("?" + p.query if p.query else "")


def _merge_reposts(results):
    """同一篇文章的转载只留第一条，其余的链接挂在它下面（2026-09-25·自检 F-16：8 条结果里常有 2 条是同一篇）。
    认法从严：摘要开头 30 个字相同（同一篇正文才会这样），**且**标题整句相同、或第一段（「 - 作者 - 站名」之前那截）相同；
    同题的系列文章（第一章 / 第二章）摘要不同，不并。返回 [(结果, [并进来的转载链接…])]——链接一条不丢，只省掉重复的摘要。"""
    out, keys, pages = [], [], {}
    for r in results:
        full, head, snip = _repost_key(r)
        hit = pages.get(_same_page_key(r.get("url")))  # 同一页面的手机版 / 电脑版：直接并（2026-09-27 本机自检 F-16）
        if hit is None and len(snip) >= 20:
            for i, (f2, h2, s2) in enumerate(keys):
                if snip == s2 and ((len(full) >= 6 and full == f2) or (len(head) >= 8 and head == h2)):
                    hit = i
                    break
        if hit is None:
            keys.append((full, head, snip))
            out.append((r, []))
            pk = _same_page_key(r.get("url"))
            if pk:
                pages.setdefault(pk, len(out) - 1)
        else:
            out[hit][1].append(r["url"])
    return out


_ENGINE_CN = {"bing_cn": "国内直连的搜索引擎", "duckduckgo": "海外搜索引擎（走代理）"}
_POLICY_Q = re.compile(r"政策|法规|条例|规定|办法|通知|意见|文件|标准|公告")
_GOV_HOST = (".gov.cn", ".gov")


def _search_notes(query, results, engine, elapsed, fell_back):
    """搜索回执末尾的几句说明（2026-09-27 云端 F-08 / F-19、本机 F-16）：这批结果从哪来、用了多久；
    查询里的几个词大多没对上时如实提醒（别拿不相干的结果当真）；问政策却没有政府网站的来源时提示怎么找原文。只加说明、一条结果不删。"""
    notes = ["〔这批结果来自：%s · 用时 %.1f 秒%s〕" % (_ENGINE_CN.get(engine, engine), elapsed,
                                                   "；首选的引擎这次没连上或没结果，这是后备引擎给的" if fell_back else "")]
    terms = [t for t in re.split(r"\s+", query.strip()) if len(t) >= 2]
    if len(terms) >= 3 and results:
        def _cov(r):
            blob = ((r.get("title") or "") + " " + (r.get("snippet") or "")).lower()
            return sum(1 for t in terms if t.lower() in blob)

        if max(_cov(r) for r in results) <= 1:
            notes.append("〔提醒：这批结果几乎只对上了查询里的一个词，「%s」这些限定词都没对上——多半和要找的不相干。"
                         "换个说法再搜（比如把关键词连起来写、换同义词），或用 web_fetch 直接抓专门的网站〕" % " / ".join(terms[1:4]))
    if _POLICY_Q.search(query) and results:
        def _is_gov(u):
            h = (urllib.parse.urlsplit(str(u or "")).hostname or "").lower()
            return h.endswith(_GOV_HOST)

        if not any(_is_gov(r.get("url")) for r in results):
            notes.append("〔这批结果里没有政府网站的来源——要政策原文，可以在查询里加上「site:gov.cn」再搜一次〕")
    return "\n".join(notes)


# 搜索结果按来源排先后（2026-09-25·自检 F-16 收尾）：政务 / 教育 / 科研、官方开发者与帮助中心、主要官方媒体往前；
#   常见的转载聚合、文库、自媒体号往后。**只调先后、一条不删**，同一档里保持搜索引擎原来的顺序，认不出的站一律中间档不动；
#   转载并条时留下的主条目也就成了靠前那档（多半是原始出处）。web_search 与豆包搜索同一把尺。
_SRC_TIER_UP_SUFFIX = (".gov.cn", ".gov", ".edu.cn", ".edu", ".ac.cn")
_SRC_TIER_UP_HOSTS = ("xinhuanet.com", "news.cn", "people.com.cn", "cctv.com", "cctv.cn", "chinanews.com.cn", "gmw.cn", "ce.cn", "cnr.cn")
_SRC_TIER_UP_PREFIX = ("developer.", "developers.", "help.", "support.")
_SRC_TIER_DOWN_HOSTS = ("360doc.com", "doc88.com", "docin.com", "book118.com", "wenku.baidu.com", "baijiahao.baidu.com",
                        "mbd.baidu.com", "csdn.net", "toutiao.com")
_SRC_TIER_DOWN_PATHS = ("sohu.com/a/", "163.com/dy/")


def _source_tier(url):
    """0＝往前（政务 / 教育 / 科研 / 官方开发者与帮助中心 / 主要官方媒体）、2＝往后（转载聚合 / 文库 / 自媒体号）、1＝其余不动。"""
    try:
        p = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return 1
    host = (p.hostname or "").lower()
    if not host:
        return 1

    def _on(d):
        return host == d or host.endswith("." + d)

    if host.endswith(_SRC_TIER_UP_SUFFIX) or any(_on(d) for d in _SRC_TIER_UP_HOSTS) or host.startswith(_SRC_TIER_UP_PREFIX):
        return 0
    if any(_on(d) for d in _SRC_TIER_DOWN_HOSTS) or any(x in host + (p.path or "") for x in _SRC_TIER_DOWN_PATHS):
        return 2
    return 1


def _rank_by_source(items, url_of=lambda r: r.get("url")):
    """按 _source_tier 稳定排序：只调先后、一条不删、同档保持原序。"""
    return [it for _, it in sorted(enumerate(items or []), key=lambda t: (_source_tier(url_of(t[1])), t[0]))]


def tool_web_search(args):
    """联网搜索：返回若干条「标题 + 真实链接 + 摘要」。多引擎兜底——按有没有代理决定先打谁：
    有 VPN 走 DuckDuckGo（海外），没 VPN 走必应中国站（国内直连），任一引擎搜到即返回。
    这样云服务器、以及没翻墙用国产大模型的桌面端，联网搜索都能用（用户 2026-07-13）。"""
    query = (args.get("query") or "").strip()
    if not query:
        return "错误：缺少 query（搜索关键词）。"
    reached_any = False   # 有没有哪个引擎真连上了（连上但没命中→「没搜到」；一个都没连上→「搜索失败」）
    last_err = ""
    tried = []            # 试过哪几家（回执写明·2026-09-27 本机自检 F-15）
    blocked = []          # 被拦下的：(引擎, 原因)——不算「连上了没结果」（2026-09-27 本机自检 F-01）
    import time as _time

    _t0 = _time.time()
    for _k, (_name, fn) in enumerate(_t._web_search_engines()):
        tried.append(str(_name))
        if _SEARCH_BLOCKED_UNTIL.get(_name, 0) > _t0:
            blocked.append((_name, "刚被拦过，这会儿先跳过"))
            continue
        try:
            engine_results = fn(query, timeout=12)
        except _SearchBlocked as e:
            blocked.append((_name, str(e)))
            _SEARCH_BLOCKED_UNTIL[_name] = _time.time() + _SEARCH_BLOCK_COOLDOWN
            continue
        except Exception as e:  # noqa: BLE001  这个引擎连不上/超时→换下一个引擎兜底
            _net.close_http_error(e)
            last_err = _net_err_cn(e)
            continue
        reached_any = True
        results = _rank_by_source([r for r in engine_results if r.get("url")][:8])  # 前 8 条里按来源排先后（只调先后、一条不删）
        if not results:
            continue  # 这个引擎连上了但没命中→再试下一个
        merged = _merge_reposts(results)
        _NO_HIT_STREAK["n"] = 0
        # 模块H·联网来源：把真搜到的结果 URL（+标题）登记为本轮「联网」来源——这些标题/摘要确实进了模型上下文（§10.3 tag URLs）。
        #   同一篇的转载并条后只记主条目（2026-09-25：原先并条前就记，依据来源里同一篇文章列好几遍；转载地址照旧列在回执那条下面）。
        for r, _dups in merged:
            _t._push_web_source(r["url"], r.get("title") or "")
        # 批量抓取「原地打转」的另一侧解药（用户 2026-07-15）：结果里之前**已抓过**的链接就地标 ✓、
        #   引导模型优先抓没标 ✓ 的，别再回头重复抓同一批（跨轮尤其关键——新一轮重搜同一关键词时，上几轮抓过的
        #   会带着 ✓ 回来，模型一眼看出进度往前走）。台账为空时一个 ✓ 都不加、输出与从前逐字一致（零回归）。
        already = 0
        n_dup = len(results) - len(merged)
        lines = [f"搜索「{query}」的结果（共 {len(merged)} 条" + (f"；另有 {n_dup} 条是同一篇的转载，已并到对应条目下" if n_dup else "") + "）："]
        for i, (r, dups) in enumerate(merged, 1):
            title = (r.get("title") or "(无标题)")[:120]
            snippet = (r.get("snippet") or "")[:200]
            hit = _ledger_hit(r["url"])  # 抓过没（两个搜索工具共用同一去重感知）
            if hit:
                already += 1
                lines.append(f"{i}. [✓已抓过·约{hit['chars']}字] {title}\n   链接：{r['url']}\n"
                             f"   （无需重复抓取；要看内容直接用 read_file 读「{hit['file']}」）")
            else:
                lines.append(f"{i}. {title}\n   链接：{r['url']}\n   摘要：{snippet}")
            if dups:
                lines.append("   同一篇的转载：" + "、".join(dups))
        tail = _ledger_search_tail(already, len(merged))  # 末尾去重引导（还有没抓过→优先抓没✓的；整批全抓过→下车道+总进度）
        if tail:
            lines.append(tail)
        lines.append("\n要看某条的完整内容，用 web_fetch 抓取它的「链接」。")
        lines.append(_search_notes(query, [r for r, _d in merged], _name, _time.time() - _t0, _k > 0))
        return "\n".join(lines)
    # 2026-09-27 本机自检 F-15：「没结果」和「连不上」分开说——前者该换说法，后者是网络 / 代理的事，换关键词没用
    _who = "、".join(dict.fromkeys(_ENGINE_CN.get(n, n) for n in tried)) or "搜索源"
    _bw = "，或用 browser 打开搜索页看" if _browser_in_hand() else ""
    _blk = "、".join("%s（%s）" % (_ENGINE_CN.get(n, n), why) for n, why in blocked)
    if reached_any:  # 引擎连上了、只是没命中
        _NO_HIT_STREAK["n"] += 1
        _tip = ("换个更常见的说法 / 关键词再搜" if _NO_HIT_STREAK["n"] < 2 else  # 连着两次常见词都搜不到：不再劝换词（2026-09-28 F-05）
                f"这一轮已经连着 {_NO_HIT_STREAK['n']} 次搜不到了——常见的说法也搜不到，更像是搜索源的问题（限流 / 页面变了），换词意义不大：过一两分钟再搜")
        return (f"没搜到「{query}」的结果：{'没被拦下的搜索引擎' if blocked else _who}都连上了，但没有一条对得上。{_tip}；"
                f"要查的是某个已知网站，直接用 web_fetch 抓它的网址{_bw}。" + (f"（另外，{_blk}这次被拦下了。）" if blocked else ""))
    if blocked:  # 连上了，但被拦（验证码 / 限流）：不是没结果，换关键词没用
        return (f"搜索这次被拦下了：{_blk}——不是没结果，换关键词没用。过一两分钟再搜；"
                f"要看的网址已知就直接 web_fetch{_bw}。" + (f"（其余{_who}里没被拦的也没连上：{last_err[:160]}）" if last_err else ""))
    return (f"搜索失败：{_who}都没连上（最后一个错：{last_err[:200]}）——是网络 / 代理的问题，换关键词没用。"
            f"可稍后重试；要看的网址已知就直接 web_fetch{(' 或用 browser 打开' if _bw else '')}。")
