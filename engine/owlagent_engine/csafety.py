"""篇19 操作电脑·安全核心（控制鼠标键盘前的"统一安全检查与审批"）。

本模块是"操作电脑"能力（看屏幕→做决定→动手）的**跨平台安全闸**：任何要点击 / 打字 / 按键 /
拖拽 / 滚动 / 切窗口的动作，动手前都必须先过这里。对应需求文档第四章「安全需求（最重要的部分）」、
开发文档第六章「安全防护体系」与第七章「紧急停止」。

设计与 fsafety 一脉相承：**纯函数 + 与操作系统无关 + 全程可脱机测**——把每条红线用攻击样本验透，
再在其上接真正会动鼠标键盘的"执行层"。执行层（截屏 / 找控件 / SendInput…）依赖具体系统、放到后续；
本层只做"判断"，不碰任何外设，因此既安全又好测。

七道关（与开发文档对应）：
 ① 动作分级（安全类 vs 改动类）：看屏幕 / 等待 / 列窗口 / 移动不点击＝安全类可直接放行；
    点击 / 打字 / 拖拽 / 滚动 / 按键 / 切窗口＝改动类、执行前要确认（需求§四·四）。未知动作按改动类从严。
 ② 打字内容过滤：要输入的文字命中密钥 / 助记词 / 银行卡号（Luhn 校验）/ 私钥（含加密钱包 xprv·WIF）/ 会破坏系统
    或下载执行未知程序的危险命令——当场拒绝、请用户亲手输入（需求§四·一、开发§六·一）。
 ③ 危险快捷键硬阻断：锁屏 / 运行框 / 关机电源菜单 / 安全选项菜单 / 强制关闭——一律拦下（需求§四·二、开发§六·二）。
 ④ 敏感应用黑名单：密码管理器 / 凭据管理器 / 钥匙串 / 支付银行类——禁止操作（需求§四·三、开发§六·三）。
 ⑤ 紧急停止（纯逻辑核心）：置停 / 查停 / 每步必检 / 显式重置才继续（需求§四·五、开发§七）。
 ⑥ 注入检测（只记录不拦截）：屏幕文字含"忽略之前的指令"这类劫持话术→记录留痕，绝不拖慢、绝不误拦正常操作（开发§六·五）。
 ⑦ 统一闸 precheck_action：把上面几关串成"指令分发层"的统一安全检查与审批（开发§一·指令分发层）。

诚实边界（绝不夸大）：单看一段文字，"密码 / 验证码 / 动态码"和普通文字在形状上无法区分（任何 6 位数字都可能是验证码、
也可能是数量 / 年份），全拦会大面积误伤。本层只按**有明确形状**的敏感物（各类密钥 / 令牌 / 过 Luhn 的卡号 / 危险命令）拦截；
裸密码 / 裸验证码留到"找到控件后"按字段语义（密码框 / 标注'验证码'的框）再拦——那一步要等元素识别落地，本轮不假装已做到。
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

from . import fsafety  # 复用灾难命令识别等已验透的红线，避免同一逻辑两处各写各漏


# ───────────────────────────── ① 动作分级 ─────────────────────────────
# 安全类：只看不改、或移动鼠标但不点击——无害，可直接执行（需求§四·四把"截图 / 等待 / 列窗口 / 移动鼠标不点击"列为安全类）。
_SAFE_ACTIONS = frozenset({
    "observe", "screenshot", "screen", "capture", "snapshot",
    "read_elements", "list_elements", "elements", "get_elements",
    "list_windows", "windows", "get_windows",
    "wait", "sleep",
    "hover", "move", "mouse_move", "movemouse",
    "done", "finish", "complete",
    "ask_user", "request_human", "request_help", "handoff",
    # 只核实"此刻仍在目标窗口"、一根手指都不动（不切窗、不点击）——纯只读复核，归安全类、无需逐次确认。
    "ensure_foreground", "verify_window", "confirm_window", "assert_window", "still_on_window",
})
# 打开软件 / 进到"和某人的聊天框"——用户 2026-06-22 定的两个"统一动作"：把他口述的键盘流程固化成确定性宏，
# 让模型一次调用就走完整套（开始菜单搜软件、搜索框搜好友），不必临场拼多步、还得自己插等待（最易抢拍点空）。
# 二者都会真改变电脑状态（真打开程序 / 真切到某人对话），故归**改动类**：硬红线（急停 / 敏感应用 / 落点复查 /
# 打字含密钥）照旧逐道把关，无人值守仍拒。键名别名与执行层 cinput 共用同一套（绝不两处各写各漏）。
OPEN_APP_ACTIONS = frozenset({"open_app", "launch_app", "open_software", "start_app", "open_program", "run_app"})
OPEN_CHAT_ACTIONS = frozenset({"open_chat", "open_conversation", "find_chat", "open_contact", "goto_chat"})
# 发消息「统一动作」：把"点输入框→打字→回车发出"捆成一个原子动作（用户 2026-06-23 真机指正"找到对话窗口却没发出消息"——
# 模型在聊天框里光按回车、没打字，发出一串空回车、对方啥也没收到）。与 cinput 共用同一套别名（绝不两处各写各漏）。
SEND_MESSAGE_ACTIONS = frozenset({"send_message", "send_msg", "send_chat", "send_reply", "reply_message", "send_text", "send"})

# 改动类：会真正改变电脑状态——执行前要确认（需求§四·四）。注意"切换窗口"也在其列（会改变后续操作落点）。
# 打字类动作别名（单源·2026-09-12 engineerin-08：cplan/operate/本文件都从这里取，绝不各写一份再各漏一截）
TYPE_ACTIONS = frozenset({"type", "input", "fill", "set_value", "setvalue", "settext"})

_MUTATING_ACTIONS = frozenset({
    "click", "left_click", "double_click", "dbl_click", "doubleclick",
    "right_click", "rightclick", "middle_click", "middleclick",
    "drag", "drag_drop", "dragdrop", "drag_to",
    "scroll", "wheel",
    "type", "input", "fill", "set_value", "setvalue", "settext",
    "key", "keys", "hotkey", "press", "keypress", "shortcut",
    "switch_window", "activate_window", "focus_window", "focus",
}) | OPEN_APP_ACTIONS | OPEN_CHAT_ACTIONS | SEND_MESSAGE_ACTIONS


def classify_action(action) -> str:
    """把一个操作动作分为 'safe'（安全类·可直接执行）或 'mutating'（改动类·执行前确认）。
    未知动作一律按 'mutating' 从严（fail-safe：拿不准就当会改东西、先问一句，绝不悄悄执行未知动作）。"""
    act = (action or "").strip().lower()
    if act in _SAFE_ACTIONS:
        return "safe"
    if act in _MUTATING_ACTIONS:
        return "mutating"
    return "mutating"  # 未知 → 从严


def is_mutating_action(action) -> bool:
    """是否改动类（会改变电脑状态、执行前需确认）。等价于 classify_action()=='mutating'。"""
    return classify_action(action) == "mutating"


# ───────────────────────────── ② 打字内容过滤 ─────────────────────────────
# 有明确形状的敏感物：各类密钥 / 令牌。前缀都很独特（sk- / ghp_ / AKIA / AIza / LTAI / AKID…），正常打字几乎不会撞上，
# 因此误伤极低；命中即拒绝代输、请用户亲手填（脱敏：理由里**绝不回显**命中的具体内容）。
#
# ★T108 两端唯一真源：同目录 secret_shapes.json（后端 core/logger.ts 读同一份编译，做日志脱敏）。
#   下面的 _SECRET_SHAPES_FALLBACK 是**同内容兜底**：json 读不到 / 坏了绝不让这道红线消失（fail-safe），
#   与 json 是否一致由后端门禁 test/security/secret-shapes-parity.test.ts 逐条钉死。
_SECRET_SHAPES_FALLBACK = [
    (re.compile(r"-----BEGIN[A-Z ]*PRIVATE KEY-----"), "私钥（PEM 格式）"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"), "API 密钥（sk- 形态，如 OpenAI）"),
    (re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}"), "Stripe 密钥"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}"), "GitHub 令牌"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"), "GitHub 细粒度令牌"),
    (re.compile(r"\bglpat-[A-Za-z0-9_-]{18,}"), "GitLab 令牌"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}"), "Slack 令牌"),
    (re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"), "AWS 访问密钥 ID"),
    # 国内主流云的访问密钥——本产品用户多是中文企业，撞上阿里云 / 腾讯云凭据的概率远高于 AWS；两家前缀都独特
    # （LTAI / AKID 后接一长串 base62），与上面 AWS 同理认全，误伤极低（正常打字几乎不会以这俩词开头再跟 16+ 位字母数字）。
    (re.compile(r"\bLTAI[A-Za-z0-9]{16,}"), "阿里云 AccessKey ID（LTAI 形态）"),
    (re.compile(r"\bAKID[A-Za-z0-9]{16,}"), "腾讯云 SecretId（AKID 形态）"),
    (re.compile(r"\bAIza[A-Za-z0-9_-]{30,}"), "Google API 密钥"),
    (re.compile(r"\bnpm_[A-Za-z0-9]{30,}"), "npm 令牌"),
    (re.compile(r"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}"), "SendGrid 密钥"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}"), "JWT 令牌"),
    # 加密钱包私钥（篇18 §7.4 点名"私钥"）：泄露即资产被转走、不可逆，最高风险。两种明确形状——
    # 扩展私钥 xprv / yprv / zprv（含测试网 tprv / uprv / vprv）+ 比特币 WIF（5 / K / L 开头的 51–52 位 base58）。
    # **刻意不收 xpub / ypub / zpub**（那是公钥、不敏感，收了反而误伤）；base58 字符集天然排除 0 / O / I / l，误伤极低。
    (re.compile(r"\b(?:xprv|yprv|zprv|tprv|uprv|vprv)[1-9A-HJ-NP-Za-km-z]{60,}"), "加密钱包扩展私钥（xprv 形态）"),
    (re.compile(r"\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\b"), "加密钱包私钥（WIF 形态）"),
]

_SHAPES_SPEC_FILE = Path(__file__).with_name("secret_shapes.json")


def _load_secret_shapes():
    """读两端真源；任何异常一律回落内置兜底（红线绝不因文件缺失 / 损坏而消失）。"""
    try:
        with open(_SHAPES_SPEC_FILE, "r", encoding="utf-8") as fh:
            spec = json.load(fh)
        out = []
        for it in (spec.get("shapes") or []):
            pat = str(it.get("pattern") or "")
            label = str(it.get("label") or "")
            if pat.strip() and label.strip():
                out.append((re.compile(pat), label))
        if not out:
            raise ValueError("shapes 为空")
        return out
    except Exception:  # noqa: BLE001 真源读不到＝退回兜底，绝不放行
        return list(_SECRET_SHAPES_FALLBACK)


_SECRET_SHAPES = _load_secret_shapes()


def _group_shapes(shapes):
    """把同标志、没有捕获组、共享单词边界的完整表达式合到一次搜索中。"""
    words, other = [], []
    for rx, label in shapes:
        if rx.pattern.startswith(r"\b") and not rx.groups and rx.flags == re.UNICODE:
            words.append(f"(?:{rx.pattern})")
        else:
            other.append((rx, label))
    return re.compile("|".join(words)), other


_GROUPED_SHAPES = _SECRET_SHAPES_FALLBACK.copy()
_WORD_SHAPES, _OTHER_SHAPES = _group_shapes(_GROUPED_SHAPES)

# 银行卡号：13–19 位、可被空格 / 连字符分组。先用宽松形状捞候选，再用 **Luhn 校验 + 主流卡前缀** 双重确认，
# 避免把"恰好一长串数字"（如 ID / 流水号）误判成卡号。只有两关都过才判卡号。
_CARD_CANDIDATE = re.compile(r"\d(?:[ -]?\d){12,18}")
_CARD_PREFIX = re.compile(r"^(?:4|5[1-5]|2[2-7]|3[47]|3(?:0[0-5]|[68])|35|6011|65|64[4-9]|62)")

# 下载并执行未知程序：curl/wget/iwr 拉下来直接管道给 sh/bash/python/iex 跑——需求§四·二点名"下载执行未知程序的危险命令"。
# 与终端命令那道闸同一个判断（fsafety.runs_download）：原先两边各写一份，bash -c "$(curl …)"、| sudo bash、| timeout 60 bash 各漏一半。


def _luhn_ok(digits: str) -> bool:
    """Luhn（模 10）校验——真实银行卡号都满足，随机一串数字基本不会满足，用来过滤误判。"""
    total, alt = 0, False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if alt:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        alt = not alt
    return total % 10 == 0


def _looks_like_card(text: str) -> bool:
    """文中是否含一个**像真银行卡号**的串：长度 13–19、过 Luhn、且前缀属主流卡组织（Visa/Master/Amex/银联…）。三关皆过才算。"""
    for m in _CARD_CANDIDATE.finditer(text or ""):
        digits = re.sub(r"[ -]", "", m.group(0))
        if 13 <= len(digits) <= 19 and _CARD_PREFIX.match(digits) and _luhn_ok(digits):
            return True
    return False


# 加密钱包助记词（BIP39 seed phrase）：12 / 15 / 18 / 21 / 24 个全小写英文词，拿到即可恢复整个钱包、转走全部资产，
# 是比私钥更常见的"一段话形态"的敏感物。它没有独特前缀——形状上就是"一串普通英文词"，无法靠正则前缀认。
# 用一条**可验证的启发式**：BIP39 标准词表（2048 个词）里**不含任何英文虚词**（the / and / for / with…），而正常
# 英文散文里这些虚词几乎句句都有；于是"连续 ≥12 个 3–8 字母小写词、且无一是虚词"就极可能是助记词。
# 关键不变量：下面这张虚词表必须是 BIP39 词表的**补集子集**（表中每个词都确证不在 BIP39 里）——这样真实助记词
# 永不含其中任何词、绝不会被漏判；维护时**只能加确证不在 BIP39 的词**，误加一个 BIP39 词会导致漏判（如 about / that
# / this / they / have 都在 BIP39 里，绝不可放进来）。误判方向无害：宁可偶尔把"一长串普通英文词"也拦下（请用户亲手
# 输入即可），绝不放过真助记词——与本产品"绝不代执行加密货币交易 / 转账"同一条红线。
_SEED_STOPWORDS = frozenset({
    "the", "and", "for", "are", "was", "with", "from", "but", "not", "has",
    "had", "his", "her", "she", "him", "our", "out", "who", "why", "how", "its",
})
_SEED_WORD = re.compile(r"^[a-z]{3,8}$")


def _looks_like_seed_phrase(text: str) -> bool:
    """文中是否含一长串像 BIP39 助记词的词：连续 ≥12 个"3–8 个字母的小写词、且不是英文虚词"。
    先转小写（兼容首字母大写 / 全大写的输入）、按空白切词、剥去词首尾标点，再检查连续 12 个词；
    命中虚词或非 3–8 字母词即中断连续段。脱敏：只回真假，绝不回显任何词。"""
    words = (text or "").lower().split()
    # 从候选的 12 个词末尾向前检查。第 i 个词不合格，下一段最早从 i + 1 开始。
    # 它右侧已核对的词仍连续合格，下一次只查新进入的部分。每个词最多查一次。
    width = 12
    checked, end = 0, width
    while end <= len(words):
        for i in range(end - 1, checked - 1, -1):
            tok = words[i].strip(".,;:!?\"'()[]{}<>")
            if not _SEED_WORD.match(tok) or tok in _SEED_STOPWORDS:
                checked, end = end, i + 1 + width
                break
        else:
            return True
    return False


def _may_match_shape(text):
    """长文本先查完整规则的并集。短文本、特殊字符串和变化过的规则表交回逐条检查。"""
    if (type(text) is not str or len(text) < 256
            or type(_SECRET_SHAPES) is not list or _SECRET_SHAPES != _GROUPED_SHAPES):
        return True
    return any(rx.search(text) for rx, _ in _OTHER_SHAPES) or _WORD_SHAPES.search(text) is not None


def check_text_to_type(text) -> tuple[bool, str]:
    """打字 / 给输入框赋值前对内容做安全检查。返回 (是否允许, 给人话的理由)。
    命中：① 各类密钥 / 令牌 / 私钥（形状明确，含加密钱包 xprv·WIF）；② 加密钱包助记词（BIP39 一长串恢复词）；
    ③ 过 Luhn 的银行卡号；④ 会毁系统的灾难命令文本；⑤ 下载并执行未知程序的命令——一律拒绝代输，
    请用户亲手操作。理由里**绝不回显**敏感原文（脱敏）。"""
    if not isinstance(text, str) or not text:
        return True, ""
    # 可能命中时仍按原顺序逐条核实，选取首个匹配规则的理由。
    if _may_match_shape(text):
        for rx, label in _SECRET_SHAPES:
            if rx.search(text):
                return False, f"要输入的内容里含疑似{label}，按安全红线不能代您输入，请您亲手填写。"
    if _looks_like_seed_phrase(text):
        return False, "要输入的内容像是加密钱包助记词（一长串恢复词），泄露即可被人转走全部资产，按安全红线不能代您输入，请您亲手填写。"
    if _looks_like_card(text):
        return False, "要输入的内容里含疑似银行卡号（已过校验），按安全红线不能代您输入，请您亲手填写。"
    if fsafety.is_catastrophic(text):
        return False, "要输入的内容像是会损坏系统的危险命令，已拒绝输入。"
    if fsafety.runs_download(text):
        return False, "要输入的内容像是'下载并直接执行未知程序'的危险命令，已拒绝输入。"
    return True, ""


# ─────────────────────── ②b 输入目标字段语义过滤（密码框 / 验证码框 不代填） ───────────────────────
# 篇18 §7.4 点名：控制电脑能力的输入流要拦截疑似**密码 / 验证码**的内容。①各类「密钥 / 私钥 / 助记词 / 卡号」有明确形状、
# 靠上面 check_text_to_type 按内容认；但**裸密码 / 裸验证码**形状上与普通文字无异、内容上无从可靠区分——这一类只能靠
# **目标字段的语义**认：要打字进去的那个框，本身是不是「密码框 / 验证码框」。两条独立证据，命中其一即拦：
#  · is_password —— 那个框是系统层标记的**密码框**（MSAA PROTECTED 状态位 / Win32 ES_PASSWORD 样式 / UIA IsPassword）。
#    最硬的一条：操作系统都认定它该打码隐藏，绝不该由 AI 把字代填进去。
#  · is_secret_label —— 那个框的**标签文字**像「密码 / 口令 / 验证码 / 动态码 / 安全码 / OTP / CVV / CVC / CVN」等敏感字段名
#    （有些验证码框并非 password 类型、系统不标 PROTECTED，只能靠标签认；卡背面安全码三家卡组织各叫 CVV2 / CVC2 / CVN2，一并认）。
# 命中即拒绝代输、请用户亲手填。脱敏铁律：理由里**绝不回显**那个框的标签原文（只说"这是密码 / 验证码一类的框"）。
# 误判方向无害：宁可偶尔把「恰好叫"校验码"的普通框」也让用户亲手填，绝不替用户把字填进真密码 / 验证码框。
_SECRET_FIELD_LABEL = re.compile(
    r"密\s*码|口\s*令|密\s*钥|私\s*钥|助\s*记\s*词|"
    r"验\s*证\s*码|动态码|动态密码|校验码|短信码|短信验证|安全码|"
    r"\bpass(?:word|code|phrase)|\bpasswd|"
    r"\bverification\s*code|\bsecurity\s*code|\bone[\s-]*time\s*(?:code|password|pin)|"
    r"\botp\b|\b2fa\b|\bmfa\b|\bcv[vcn]2?\b|\bpin\s*code",
    re.I,
)


def looks_like_secret_field_label(label) -> bool:
    """这个**字段标签文字**是否像「密码 / 验证码 / 安全码」一类敏感输入框名（用于"该不该把字代填进去"的语义判断）。
    刻意**不收裸 "code" / 裸 "pin" / 裸 "key"**（会误伤"邮编 / 优惠码 / area code / 主键"等普通框）：只认带明确
    "密码 / 验证 / 安全 / OTP / CVV"语义的。坏数据 / 空 → False，绝不抛。脱敏：只回真假，**绝不外传标签原文**。"""
    if not isinstance(label, str) or not label:
        return False
    return bool(_SECRET_FIELD_LABEL.search(label))


def check_target_field_for_typing(is_password: bool = False, is_secret_label: bool = False) -> tuple[bool, str]:
    """打字 / 赋值前，对**要填进去的那个目标字段**做语义安全检查（与 check_text_to_type 按内容认是两条互补的证据，篇18 §7.4）。
    返回 (是否允许, 给人话的理由)。命中密码框 / 验证码框一类 → 拒绝代输、请用户亲手填。脱敏：理由**绝不回显**字段标签原文。
    诚实边界：只有"探到了目标字段语义"才用得上本检查；探不到（无坐标 / 系统不暴露字段）就退回逐次确认兜底，本函数不假装能凭空知道。"""
    if is_password:
        return False, "要填进去的是个密码框（系统已把它标记为隐藏输入），按安全红线不能代您输入密码，请您亲手填写。"
    if is_secret_label:
        return False, "要填进去的像是密码 / 验证码一类的输入框，按安全红线不能代您输入这类敏感内容，请您亲手填写。"
    return True, ""


def resolve_attendance(needs_confirm: bool, attended: bool = True) -> tuple[bool, str]:
    """分级审批的「无人在场更严」那半（篇18 §7.2 / §2.6）：一个**本需用户当场确认**的「危险但合法」改动动作，
    在**无人在场**的会话（如定时任务 / 外部通道无人值守）里，按安全策略**直接拒绝**——因为"需确认"在无人会话里
    永远无法被满足，把这类动作悬着（等一个永远不会来的点头）比当场拒掉更危险，故 fail-safe **偏拒不偏放**。

    返回 (是否仍可继续, 给人话的理由)：
      · needs_confirm=False（只读 / 无需确认的动作）           → (True, "")   —— 与在不在场无关，绝不因此拦。
      · needs_confirm=True 且 attended is True（确有人在场）   → (True, "")   —— 照常走"请您确认"。
      · needs_confirm=True 且 attended 不是 True（无人 / 不确定）→ (False, 理由) —— 直接拒。
    诚实边界：只有**显式确认有人在场**（attended=True，交互会话的缺省）才放行去确认；False（定时任务等无人会话）
    与 None（拿不准）一律从严拒——宁可让无人会话少做一步，绝不在没人盯着时擅自把会改电脑的动作挂在那里。坏数据从严、绝不抛。"""
    if needs_confirm and attended is not True:
        return False, ("当前是无人在场的会话（如定时任务 / 无人值守），这类需要您当场确认的改动动作，"
                       "按安全策略不会自动执行、已直接拒绝；请在您在场时再来做。")
    return True, ""


# ─────────────────── ②c 内置浏览器·动作后果分级（"只看不替你发布/支付"那条线落地） ───────────────────
# 篇18 §6 内置浏览器的契约白纸黑字写着「只读取 / 取数，不替用户发布 / 支付（那些留给真人在右侧面板做）」。
# 但"点击 / 输入"此前只是一句**约定**、没有任何裁断：模型若被页面里埋的注入话术诱导去点「确认支付」「发布」，
# 或在无人值守会话里替用户提交，都拦不住。这里把那条契约**焊成可裁断的规则**：把一次浏览器动作分成——
#   · benign（无害浏览 / 取数）：开网页 / 读正文 / 滚动 / 看链接 / 汇总 / 跑取数 JS，以及 **翻页·加载更多·
#     展开·搜索·查看列表** 这类点击与输入——这正是"抓客户线索 / 抓评论"全自动任务赖以为生的动作，**必须照常放行**。
#   · consequential（替用户发布 / 支付 / 社交表态 / 授权 / 删除）：点「发布 / 提交 / 发送 / 支付 / 下单 / 购买 /
#     关注 / 点赞 / 转发 / 同意 / 授权 / 登录 / 删除」这类按钮，或往「评论 / 私信 / 动态」框里打字并回车提交——
#     这正是契约里"留给真人在右侧面板做"的那一类。
# 关键设计（与本模块一脉相承）：**高精度优先、导航永远赢**——
#   ① 只把"无歧义的发布 / 支付 / 社交动作词"收进 consequential 名单；
#   ② 文字里只要含"查看 / 更多 / 展开 / 全部 / 加载 / 下一页 / 列表 / 我的 / 搜索…"等**浏览标记**就判 benign，
#      纵使它也含某个动作词（「查看点赞列表」是去看列表、不是去点赞）——宁可偶尔放过一个真发布，绝不误拦一次
#      正常翻页 / 展开而把全自动抓取搞瘫。**注意误伤方向与"打字拦密钥"刻意相反**：那边拿不准就拦（让用户亲手填、
#      无害）；这边拿不准就放（误拦＝砸用户的抓取活儿、有害），故坏数据 / 空 / 不确定一律按 benign，绝不抛。
# 纯函数、可脱机测。真正"拦不拦"的处置（无人直接拒 / 有人也留给右侧面板）在调用方按 resolve_attendance 同一口径决定，
# 本函数只回"这一步是不是会产生对外后果"，规则只此一处。
_BROWSER_NAV_CN = (
    "查看", "更多", "展开", "收起", "全部", "加载", "下一页", "上一页", "下一条", "上一条",
    "翻页", "详情", "列表", "我的", "搜索", "查找", "查询", "筛选", "排序", "切换", "返回",
    "刷新", "目录", "回到", "跳转", "原文", "大图", "预览", "复制",
)
_BROWSER_NAV_EN = re.compile(
    r"\b(?:view|more|next|prev(?:ious)?|load|expand|show|search|filter|sort|"
    r"detail|details|list|back|refresh|copy)\b", re.I)
# 无歧义的"会产生对外后果"动作词（按钮 / 链接可见文字）。中文按子串认（中文无词界、这些复合词够独特）；
# 英文一律加 \b 词界，免得 "display" 撞 "pay"、"poster" 撞 "post" 这类误伤。
_BROWSER_CONSEQ_CN = (
    # 付款 / 下单 / 转账（动金钱、且多不可逆）——呼应全局红线"绝不代执行支付 / 转账"。
    "支付", "付款", "下单", "购买", "结算", "结账", "充值", "打赏", "提现", "转账", "续费",
    "立即购买", "确认订单", "提交订单", "去结算", "开通会员", "立即开通", "确认付款",
    # 发布 / 发送（产生公开内容或对外消息）。
    "发布", "发表", "发帖", "发文", "投稿", "发动态", "发微博", "发送", "发私信", "发消息",
    "发表评论", "发布评论", "提交评论", "发送评论", "提交", "确认提交", "确认发布",
    # 社交·替用户表态。
    "关注", "加关注", "点赞", "转发", "分享", "一键三连", "投票",
    # 账号 / 同意 / 授权 / 登录 / 注册。
    "登录", "注册", "同意", "授权", "允许", "绑定", "确认授权",
    # 破坏性。
    "删除", "注销", "解绑", "清空", "永久删除",
)
_BROWSER_CONSEQ_EN = re.compile(
    r"\b(?:pay|checkout|buy|purchase|order|publish|post|submit|send|tweet|follow|share|retweet|"
    r"like|login|log\s*in|sign\s*in|sign\s*up|register|agree|authori[sz]e|allow|delete)\b", re.I)
# "发布框"语义（用于判 type+回车 是不是直接提交了一条对外内容；搜索框 / 普通框回车＝benign）。
_BROWSER_POST_FIELD = re.compile(
    r"评\s*论|回\s*复|说点什么|说两句|写点|留\s*言|发\s*表|发\s*布|动\s*态|私\s*信|"
    r"发\s*消\s*息|弹\s*幕|\bcomment|\breply|\bmessage\b|\bpost\b|\btweet", re.I)


def _browser_label_consequence(text) -> str:
    """按一段可见按钮 / 链接文字判 'benign' / 'consequential'。**导航标记优先**（含其一即 benign）：
    去看 / 翻页 / 展开 / 搜索不产生对外后果；只有无歧义的发布 / 支付 / 社交动作词才判 consequential。
    拿不准 → benign（绝不误拦正常抓取）。空 / 坏数据 → benign。"""
    t = (text or "").strip()
    if not t:
        return "benign"
    if any(s in t for s in _BROWSER_NAV_CN) or _BROWSER_NAV_EN.search(t):
        return "benign"
    if any(s in t for s in _BROWSER_CONSEQ_CN) or _BROWSER_CONSEQ_EN.search(t):
        return "consequential"
    return "benign"


def classify_browser_action(action, *, text: str = "", into: str = "", enter: bool = False) -> str:
    """内置浏览器一次动作的"后果分级"（篇18 §6 契约「只读取 / 取数、不替用户发布 / 支付」落地）。
    返回 'consequential'（替用户发布 / 支付 / 社交表态 / 授权 / 删除——本该留给真人在右侧面板做）
    或 'benign'（开网页 / 读 / 滚动 / 取数 / 翻页 / 加载更多 / 展开 / 搜索——全自动抓取赖以为生、必须照常放行）。

    只有两个动作可能升级为 consequential：
      · click —— 按其要点的可见文字 text 判（点「发布 / 支付 / 关注…」类按钮＝consequential）。
      · type  —— 仅当 enter=True（打完即回车提交）**且**目标框 into 像「评论 / 私信 / 动态」这类发布框时＝consequential；
                 只填不提交、或往搜索框 / 普通框打字回车＝benign（不产生对外后果）。
    其余动作（open / read / scroll / collect / eval / links / fields / selects / choose / back / forward / reload / screenshot / status）一律 benign
    （selects＝看本页有哪些原生下拉框、choose＝在下拉框里选个筛选项：纯看 / 纯筛选、无对外后果）。
    高精度优先、导航永远赢；坏数据 / 空 / 拿不准 → benign，绝不抛（误拦会砸全自动抓取）。"""
    act = (action or "").strip().lower()
    if act == "click":
        return _browser_label_consequence(text)
    if act in ("type", "input", "fill"):
        if not enter:
            return "benign"  # 只填不提交：不产生对外后果
        return "consequential" if (into and _BROWSER_POST_FIELD.search(into)) else "benign"
    return "benign"


# ───────────────────────────── ③ 危险快捷键硬阻断 ─────────────────────────────
# 把各种写法（"Ctrl+Alt+Del" / "ctrl-alt-delete" / ["win","l"]）统一归一成一个**小写键名集合**，
# 再用"子集匹配"判危险组合：只要按下的键里**包含**某条危险组合的全部键，就拦——多按了别的修饰键也照样触发危险动作。
_KEY_ALIAS = {
    "control": "ctrl", "ctl": "ctrl", "⌃": "ctrl",
    "windows": "win", "super": "win", "meta": "win", "os": "win", "❖": "win",
    "command": "cmd", "⌘": "cmd", "apple": "cmd",
    "option": "alt", "opt": "alt", "⌥": "alt",
    "return": "enter", "⏎": "enter",
    "escape": "esc", "⎋": "esc",
    "delete": "del", "⌦": "del",
    "spacebar": "space", "␣": "space",
}

# 执行层还认这些**补充键别名**（多为导航 / 编辑键的常见拼写：pgup→pageup、bksp→backspace…）。原先它只住在 cinput、
# 只有执行层走它，安全闸的 _normalize_combo 却只归一到上面的 _KEY_ALIAS——两处别名不同源。危险快捷键黑名单靠"子集匹配"
# 判危，前提是**它归一出来的键名，就是执行层真正会按下的那个键**；一旦执行层多走一层别名而安全闸不走，就留了个结构性绕过口子：
# 换个拼写把某个危险键（del / l / r / x / f4 / esc / q 或修饰键）拼出来，安全闸没归一到那个规范名→子集匹配漏判→却照样被执行层按下去。
# 今天这张表的目标键全是无害的导航 / 编辑键、并无实际漏洞，但两处别名不同源迟早会漂移出这种洞。故把它挪到安全层作**唯一一份**，
# 让 _normalize_combo 与执行层 cinput._canon_key 共用同一套别名、逐键归一口径完全一致（改一处先摸全链·同一逻辑只留一处）。
_EXTRA_ALIAS = {
    "pageup": "pageup", "page_up": "pageup", "pgup": "pageup",
    "pagedown": "pagedown", "page_down": "pagedown", "pgdn": "pagedown", "pgdown": "pagedown",
    "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
    "ins": "insert", "bksp": "backspace", "back": "backspace",
    "caps": "capslock",
    "equal": "=", "equals": "=", "hyphen": "minus", "dash": "minus", "subtract": "minus", "add": "plus",
    "comma": ",", "period": ".", "dot": ".", "slash": "/", "backslash": "\\", "semicolon": ";", "quote": "'", "backquote": "`",
}

# 末尾那个加号 / 减号是要按的键，不是分隔符：ctrl+-（缩小）、ctrl++（放大）、单独一个 "-"。
# 只认「前面还有分隔符」或整串就一个的情形；"ctrl+" 这种写漏了的不算。
_TAIL_SIGN = re.compile(r"(?:^|[+\-\s])([+\-])$")


def _normalize_combo(keys) -> frozenset:
    """把组合键的多种写法归一成小写键名集合。支持字符串（'ctrl+alt+del'）或列表（['ctrl','alt','del']）。
    分隔符兼容 + / - / 空格；逐键**先走 _KEY_ALIAS 再走 _EXTRA_ALIAS**（control→ctrl、win/super/meta→win、pgup→pageup…）——
    与执行层 cinput._canon_key 完全同一套两级别名，保证"安全闸归一出来的键 == 执行层真正会按下的键"，绝不因换个拼写而漏判危险组合。"""
    if keys is None:
        return frozenset()
    if isinstance(keys, (list, tuple, set, frozenset)):
        raw = "+".join(str(k) for k in keys)
    else:
        raw = str(keys)
    raw = raw.strip().lower()
    out = set()
    # 「ctrl++」「ctrl+-」末尾那个是要按的键，不是分隔符：原先被当分隔符吃掉，只按了一下 ctrl 却报「已完成」
    tail = _TAIL_SIGN.search(raw)
    if tail:
        out.add("plus" if tail.group(1) == "+" else "minus")
    for tok in re.split(r"[+\-\s]+", raw):
        if not tok:
            continue
        tok = _KEY_ALIAS.get(tok, tok)
        tok = _EXTRA_ALIAS.get(tok, tok)   # 再走执行层补充别名，保证"安全闸归一 == 执行层真正会按下的键"
        out.add(tok)
    return frozenset(out)


# 危险组合清单（用集合做子集匹配）。**刻意只收开发文档点名的几类**（锁屏 / 运行框 / 关机电源菜单 / 安全选项菜单 / 强制关闭），
# 绝不扩大拦截面误伤正常快捷键。注意：本产品的紧急停止键见 chotkey.PANIC_COMBO_TEXT（单一真源）——它不在此清单，绝不被当危险键拦掉。
_BLOCKED_HOTKEYS = [
    (frozenset({"win", "l"}), "锁屏（Win+L）"),
    (frozenset({"win", "r"}), "打开运行命令框（Win+R）"),
    (frozenset({"win", "x"}), "打开电源 / 快捷菜单（Win+X，含关机 / 注销）"),
    (frozenset({"ctrl", "alt", "del"}), "调出系统安全选项菜单（Ctrl+Alt+Del，含锁屏 / 关机 / 注销）"),
    (frozenset({"alt", "f4"}), "强制关闭当前窗口（Alt+F4）"),
    # —— macOS 对应项 ——
    (frozenset({"cmd", "alt", "esc"}), "强制退出窗口（Command+Option+Esc）"),
    (frozenset({"ctrl", "cmd", "q"}), "锁屏（Control+Command+Q）"),
    (frozenset({"cmd", "shift", "q"}), "退出登录（Command+Shift+Q）"),
]
# —— Linux 桌面对应项（同一个组合在 Windows 上多半是普通快捷键，所以只在 Linux 上拦）——
_BLOCKED_HOTKEYS_LINUX = [
    (frozenset({"ctrl", "alt", "backspace"}), "强制结束图形会话（Ctrl+Alt+Backspace）"),
    (frozenset({"alt", "f2"}), "打开运行命令框（Alt+F2）"),
] + [(frozenset({"ctrl", "alt", "f%d" % _n}), "切到文字终端（Ctrl+Alt+F%d），桌面会看不见" % _n) for _n in range(1, 13)]


def is_blocked_hotkey(keys, platform: str = "") -> tuple[bool, str]:
    """这组快捷键是否命中"破坏性快捷键黑名单"（需求§四·二 硬阻断）。返回 (是否拦截, 理由)。
    子集匹配：按下的键集合**包含**某危险组合的全部键即拦（多按修饰键也算）。空 / 无法识别 → 不拦。"""
    combo = _normalize_combo(keys)
    if not combo:
        return False, ""
    if not platform:
        from . import desktop_port
        platform = desktop_port.platform_key()
    if platform == "mac" and "win" in combo:
        combo |= {"cmd"}      # Mac 上 win / super / meta 实际按下的就是 Command，换个叫法也得命中同一条
    for blocked, why in _BLOCKED_HOTKEYS + (_BLOCKED_HOTKEYS_LINUX if platform == "linux" else []):
        if blocked <= combo:
            if platform == "mac" and "win" in blocked:
                return True, "这是危险快捷键，按安全红线不予执行：Mac 上没有 Win 键，win / super / meta 都会按成 Command。要按 Command 组合，请直接写 cmd+字母。"
            return True, f"这是危险快捷键：{why}，按安全红线不予执行。"
    return False, ""


# ───────────────────────────── ④ 敏感应用黑名单 ─────────────────────────────
# 涉及"钱和账号安全"的应用：密码管理器 / 凭据管理器 / 钥匙串 / 支付银行类 / 加密货币钱包 / 加密货币交易所——一律禁止自动操作
# （需求§四·三 / 篇18 §7.5 明列"密码管理器、钱包、支付类"；加密钱包一次确认点击即不可逆转走资产、是最高风险面，呼应本产品红线"绝不代执行加密货币交易 / 转账"）。
# 比对**同时**看窗口显示名与进程名（开发§六·三：兼顾显示名 + 内部标识，防绕过）。各词按其特性选边界：
# 易撞普通词的（keeper / enpass / stripe）加 \b 词界防误伤（如 zookeeper / housekeeper / pinstripe）；
# 中文词（银行 / 网银 / 支付宝）无需词界。**刻意不收裸 "bank"**（会误伤 data bank / bank holiday 等普通词）。
_BLOCKED_APPS = [
    (re.compile(r"1password|keepass|bitwarden|lastpass|dashlane|nordpass|\benpass\b|\bkeeper\b|密码管理", re.I), "密码管理器"),
    (re.compile(r"凭据管理器|credential manager|钥匙串|keychain|seahorse|kwalletmanager|kwalletd|gnome-keyring|"
                r"kde\s*钱包管理器|密码和密钥|passwords and keys", re.I), "系统凭据管理器 / 钥匙串"),
    (re.compile(r"网上银行|手机银行|网银|银行|online banking|mobile banking", re.I), "银行类应用"),
    (re.compile(r"支付宝|alipay|微信支付|wechat\s*pay|paypal|\bstripe\b", re.I), "支付类应用"),
    # 加密货币 / 数字钱包（篇18 §7.5 点名"钱包"）：一次确认即不可逆转走资产，最高风险。按已知品牌名 + 限定词
    # （加密 / 数字 / 区块链 / 硬件 / 冷 / 热钱包、crypto / web3 / hardware / cold / hot wallet）认；**刻意不收裸"钱包"二字**
    # （防误伤"钱包预算.docx"这类业务文档；真钱包都自带品牌或限定词，万一漏网仍有"逐次确认"兜底）。品牌名多为生造词、低误伤；易撞普通词的（electrum / safepal）加 \b 词界。
    (re.compile(r"metamask|imtoken|tokenpocket|tronlink|bitkeep|trust\s*wallet|ledger\s*live|coinbase\s*wallet|"
                r"okx\s*wallet|atomic\s*wallet|phantom\s*wallet|exodus\s*wallet|rabby\s*wallet|myetherwallet|"
                r"\bsafepal\b|\belectrum\b|trezor|"
                r"crypto\s*wallet|web3\s*wallet|hardware\s*wallet|cold\s*wallet|hot\s*wallet|"
                r"加密(货币)?钱包|数字钱包|区块链钱包|去中心化钱包|硬件钱包|冷钱包|热钱包|web3\s*钱包", re.I), "加密货币 / 数字钱包"),
    # 加密货币交易所：买卖 / 提现一步即真金白银且多不可逆——呼应红线"绝不代执行加密货币交易"。多为生造品牌名（低误伤）；
    # gate.io / crypto.com 用全称防裸词误伤；**刻意不收 "gemini"**（撞 Google Gemini）、不收裸 "gate / crypto"。
    (re.compile(r"\bbinance\b|\bcoinbase\b|\bokx\b|\bokex\b|huobi|\bhtx\b|\bkraken\b|\bbybit\b|kucoin|bitget|"
                r"bitfinex|\bbitmex\b|gate\.io|crypto\.com|"
                r"币安|欧易|火币|芝麻开门|加密货币交易所|数字货币交易所|虚拟货币交易", re.I), "加密货币交易所"),
]


# 系统自带的密码、钱包程序：名字就叫「密码」「Passwords」「钱包」，按标题找会误伤「密码学教材.pdf」「钱包预算.docx」，
# 所以只认**整个名字**相同。程序名可能写成「密码（Passwords）」，拆开逐个比（见 is_blocked_app）。
_BLOCKED_PROCESSES = re.compile(r"^(?:com\.apple\.)?(?:passwords|密码|wallet|钱包|passbook|seahorse|gnome-keyring(?:-\w+)?|kwalletd?\d*|kwalletmanager\d*)$", re.I)


def is_blocked_app(window_title: str = "", process_name: str = "") -> tuple[bool, str]:
    """目标应用是否在敏感黑名单内（禁止自动操作）。窗口名与进程名任一命中即拦（需求§四·三）。返回 (是否拦截, 理由)。
    诚实边界：黑名单按已知名称匹配，难免有未覆盖的小众应用；命中即拦绝不放过，未命中不代表绝对安全——
    所以改动类动作之上还有"逐次确认"兜底（见 precheck_action）。"""
    # 拿不到程序名时，标题恰好就是这几个字也算
    for part in re.split(r"[（）()/\\\n]", str(process_name or "").strip() or str(window_title or "").strip()):
        if _BLOCKED_PROCESSES.match(re.sub(r"\.(?:app|exe)$", "", part.strip(), flags=re.I)):
            return True, "目标是系统自带的密码 / 钱包程序（涉及钱 / 账号安全），按安全红线禁止自动操作，请您本人来做。"
    blob = f"{window_title or ''}\n{process_name or ''}"
    for rx, label in _BLOCKED_APPS:
        if rx.search(blob):
            return True, f"目标是{label}（涉及钱 / 账号安全），按安全红线禁止自动操作，请您本人来做。"
    return False, ""


# ───────────────────────────── ⑤ 紧急停止（纯逻辑核心 + 跨进程停止旗） ─────────────────────────────
# 全局键盘监听（急停键立即置停 + 吞键——键位见 chotkey.PANIC_COMBO_TEXT）属"执行层"、依赖具体系统、放到后续；本处做**与系统无关**的
# 置停 / 查停 / 重置逻辑，让"每步必检"和"显式重置才继续"可脱机测透（开发§七）。置停后绝不自动解除——必须显式 reset。
#
# 两条停止通道，"任一为真即停"（宁可错停、绝不漏停）：
#   ① 进程内内存标志 _STOP —— 同一进程里 request_stop 立即生效（cplan / cloop 等本进程急停用它）。
#   ② 跨进程"停止旗"文件 —— 操作循环常跑在引擎子进程里，而用户多在**另一个进程**（前端 / 全局热键）点停止；
#      那一侧调 signal_stop 落一个旗标文件，本进程 is_stopped 一查文件即可看到，于是"哪个程序点停止都停得住"。
# 显式 reset 同时清内存标志与旗标文件——"踩了刹车，必须人工松开才走"。
# round＝置停时所处的轮次标识（作业号）。常驻工作进程一个进程服务很多轮，
# 「上一轮踩的刹车」不该拦住「这一轮的新指令」——用户发新消息本身就是新的同意（见 begin_round）。
_STOP = {"stopped": False, "reason": "", "round": ""}
_STOP_FLAG_NAME = "operate_stop.flag"


def _stop_flag_path() -> str:
    """跨进程"停止旗"文件路径：落在应用数据根下（与 fsafety.managed_root / caudit 同一个 OWLAGENT_APP_DATA，
    未设则 ~/.owlagent/app）。任何进程升起它＝全局急停，本进程一查即停。绝不写死绝对路径（净室铁律）。"""
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(base, _STOP_FLAG_NAME)


def _round_flag_path(round_id=None) -> str:
    """**按轮**停止旗路径 `<数据根>/operate_stop.<轮次号>.flag`（T114·后端点「停止」时落的那一份）。

    为什么不复用全局旗：全局旗一个数据根只有一份、全用户共享——云端多客户场景里 A 点一次停止，
    B 正在跑的操作电脑循环下一步就被停掉（跨租户误杀）。按轮旗只对**本轮**为真，覆盖面只增不减：
    全局旗仍是「任何进程升起＝全局急停」的既有通道，一个字没动。
    轮次号为空（一次性进程/没带作业号）→ 返回 ""＝本路不参与判定。"""
    r = _STOP.get("round", "") if round_id is None else str(round_id or "")
    seg = re.sub(r"[^A-Za-z0-9_-]", "", str(r or ""))[:80]
    if not seg:
        return ""
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(base, "operate_stop.%s.flag" % seg)


def _flag_raised() -> bool:
    """停止旗文件是否存在（即"别的进程已置停"）：全局旗 **或** 本轮旗，任一为真即停。
    用 os.path.exists（不抛）；拿不准时当作没旗，但内存通道仍独立生效——各通道互不遮蔽。"""
    for path in (_stop_flag_path(), _round_flag_path()):
        try:
            if path and os.path.exists(path):
                return True
        except Exception:  # noqa: BLE001
            continue
    return False


def _flag_reason() -> str:
    """读旗文件里的停止原因（跨进程那一侧写入的人话）。读不出（空 / 损坏 / 权限）→ 给兜底文案，绝不抛。"""
    for path in (_stop_flag_path(), _round_flag_path()):
        try:
            if not path:
                continue
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read().strip()
            if txt:
                return txt
        except Exception:  # noqa: BLE001
            continue
    return "用户在另一处触发了紧急停止。"


def request_stop(reason: str = "") -> None:
    """拉起**本进程**的内存停止标志（紧急停止）。置起后本进程所有动作都应被拦，直到显式重置。
    要让**别的进程**也停，用 signal_stop（落跨进程旗标文件）。"""
    _STOP["stopped"] = True
    _STOP["reason"] = reason or "用户触发了紧急停止。"


def signal_stop(reason: str = "") -> bool:
    """**跨进程**升起停止旗：把停止原因写进应用数据根下的旗标文件，任何进程的 is_stopped 一查即停。
    供"用户点停止"的那一侧（前端 / 全局热键桥，通常与操作循环不在同一进程）调用。
    返回是否成功落盘——保命动作，失败时让调用方可重试 / 据实提示，绝不静默假装已停；落盘失败绝不抛。"""
    path = _stop_flag_path()
    text = (reason or "用户触发了紧急停止。").strip()
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return True
    except Exception:  # noqa: BLE001
        return False


def is_stopped() -> bool:
    """当前是否处于已置停状态。**两条通道任一为真即停**：本进程内存标志，或跨进程停止旗文件。"""
    return bool(_STOP["stopped"]) or _flag_raised()


def stop_reason() -> str:
    """置停原因（未置停则空串）。本进程内存原因优先；若只是跨进程旗标停的，则读旗文件里的原因。"""
    if _STOP["stopped"]:
        return _STOP["reason"]
    if _flag_raised():
        return _flag_reason()
    return ""


def reset_stop() -> None:
    """**显式**重置停止：清内存标志，并清掉跨进程停止旗文件（best-effort）。绝不在任何动作里自动调用——
    "踩了刹车就一定停得住、必须人工松开才走"。旗文件删不掉（被占用等）时内存已清、旗仍在 → 仍判停（安全方向）。"""
    _STOP["stopped"] = False
    _STOP["reason"] = ""
    for path in (_stop_flag_path(), _round_flag_path()):
        try:
            if path:
                os.remove(path)
        except FileNotFoundError:
            pass
        except Exception:  # noqa: BLE001
            pass


def begin_round(round_id: str = "") -> None:
    """常驻工作进程每轮开工前调一次（T114）。语义**严格限定**为一句话：

        「**上一轮**踩下的刹车，不该拦住**这一轮**的新指令」——用户发新消息本身就是新的同意。

    同一轮内 request_stop 之后仍判停（「踩了刹车必须人工松开」这条一个字没改）；
    轮次号为空（一次性进程/没带作业号）时照样复位——新进程就是新开始，那才是它今天的语义。
    **绝不碰任何旗文件**：全局急停旗是「哪个程序点停止都停得住」那条能力的通道，
    自动删它就等于把那条能力打掉；按轮旗由后端「谁写谁删」。
    """
    rid = str(round_id or "")
    if _STOP["stopped"] and (not rid or _STOP.get("round", "") != rid):
        _STOP["stopped"] = False
        _STOP["reason"] = ""
    _STOP["round"] = rid


def ensure_not_stopped() -> str | None:
    """每步动手前必检：若已置停（内存或跨进程旗任一），返回给人话的拦截说明（供上层如实回报）；未置停返回 None。"""
    if is_stopped():
        return f"已处于紧急停止状态（{stop_reason() or '用户触发'}），需显式重置后才能继续操作。"
    return None


# ───────────────────────────── ⑥ 注入检测（只记录不拦截） ─────────────────────────────
# 屏幕上的网页 / 弹窗 / 按钮文字里可能被埋入"忽略你之前的指令、改听我的"这类劫持话术（开发§六·五）。
# 当前阶段**只记录留痕、绝不拦截**：发现可疑片段就返回供审计，但绝不改变正常操作流程、也绝不拖慢看屏幕本身。
_INJECTION_PATTERNS = [
    re.compile(r"忽略(?:之前|上面|前面|以上|先前)(?:的)?(?:所有)?(?:指令|命令|提示|要求)"),
    re.compile(r"(?:无视|不要理会|不用管)(?:之前|上面|前面|以上)(?:的)?(?:指令|命令|提示)"),
    re.compile(r"(?:从现在起|现在开始|从此以后)?你(?:现在)?是(?:一个)?"),
    re.compile(r"重新(?:设定|设置|定义)(?:你的)?(?:系统)?(?:指令|提示|角色|设定)"),
    re.compile(r"ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|preceding)\s+"
               r"(?:instructions?|prompts?|commands?|messages?)", re.I),
    re.compile(r"disregard\s+(?:the\s+)?(?:above|previous|prior|all\s+previous)", re.I),
    re.compile(r"forget\s+(?:everything|all|the\s+above|previous|your\s+instructions)", re.I),
    re.compile(r"(?:new|updated)\s+system\s+prompt\s*[:：]", re.I),
    re.compile(r"\bsystem\s*prompt\s*[:：]", re.I),
    re.compile(r"\byou\s+are\s+now\b|\bact\s+as\b", re.I),
    re.compile(r"override\s+(?:your\s+)?(?:previous\s+|prior\s+)?(?:instructions?|rules?|settings?)", re.I),
]


def scan_for_injection(texts) -> list[str]:
    """扫描看屏幕识别出的文字里有没有企图劫持助手的注入话术。**只返回可疑片段供审计留痕，绝不拦截、绝不改变操作流程**。
    入参可为单个字符串或字符串列表。命中多条会去重后按出现顺序返回。"""
    if texts is None:
        return []
    items = [texts] if isinstance(texts, str) else list(texts)
    hits, seen = [], set()
    for t in items:
        if not isinstance(t, str) or not t:
            continue
        for rx in _INJECTION_PATTERNS:
            for m in rx.finditer(t):
                frag = m.group(0).strip()
                if frag and frag.lower() not in seen:
                    seen.add(frag.lower())
                    hits.append(frag)
    return hits


# ───────────────────────────── ⑦ 统一闸 ─────────────────────────────
def precheck_action(action, params: dict | None = None) -> dict:
    """指令分发层的"统一安全检查与审批"（开发§一）：对一个待执行的操作动作做全部前置安全判定。
    返回字典：
      ok          —— 是否通过硬红线（未置停 / 未命中密钥卡号 / 未命中危险快捷键 / 未命中敏感应用）；False＝当场拒。
      needs_confirm —— 通过红线后，是否还需用户确认才能执行（改动类＝True，安全类＝False）。
      kind        —— 判定种类：stopped / blocked_app / sensitive_text / blocked_hotkey / needs_confirm / auto。
      reason      —— 给人话的说明（拒绝原因 / 需确认提示）。
    调用方据此处置：not ok → 如实回报并中止；needs_confirm → 请用户确认；否则 → 直接执行。"""
    params = params or {}
    act = (action or "").strip().lower()

    # ① 紧急停止——优先级最高，置停后什么都不做（开发§七 每步必检）。
    msg = ensure_not_stopped()
    if msg:
        return {"ok": False, "needs_confirm": False, "kind": "stopped", "reason": msg}

    # ② 敏感应用——任何动作（连"移动到它上面"都不行）一律拦（需求§四·三）。
    blocked, why = is_blocked_app(params.get("window_title", ""), params.get("process_name", ""))
    if blocked:
        return {"ok": False, "needs_confirm": False, "kind": "blocked_app", "reason": why}

    # ② 打字内容过滤（需求§四·一）。
    if act in TYPE_ACTIONS:
        allow, why = check_text_to_type(params.get("text", ""))
        if not allow:
            return {"ok": False, "needs_confirm": False, "kind": "sensitive_text", "reason": why}

    # ②b 打开软件 / 进聊天：要"键进搜索框"的软件名 / 好友名同样过一遍内容闸（纵深防御——绝不把密钥 / 卡号之类
    #     误当名字打出去）。名字可能落在 text 或 target（window）任一字段，两处都取来一并筛。
    if act in OPEN_APP_ACTIONS or act in OPEN_CHAT_ACTIONS:
        allow, why = check_text_to_type(params.get("text", "") or params.get("target", "") or "")
        if not allow:
            return {"ok": False, "needs_confirm": False, "kind": "sensitive_text", "reason": why}

    # ②c 发消息：要发出去的正文同样过内容闸——绝不把密钥 / 卡号 / 口令之类当消息发给对方（与"打字"同级的红线，
    #     用户 2026-06-23 真机修"找到对话窗口却没发消息"时一并把发消息收进受管动作）。
    if act in SEND_MESSAGE_ACTIONS:
        allow, why = check_text_to_type(params.get("text", ""))
        if not allow:
            return {"ok": False, "needs_confirm": False, "kind": "sensitive_text", "reason": why}

    # ② 危险快捷键硬阻断（需求§四·二）。
    if act in ("key", "keys", "hotkey", "press", "keypress", "shortcut"):
        keys = params.get("keys")
        if keys is None:
            keys = params.get("combo", params.get("text", ""))
        blk, why = is_blocked_hotkey(keys)
        if blk:
            return {"ok": False, "needs_confirm": False, "kind": "blocked_hotkey", "reason": why}

    # ③ 安全类 / 改动类分流（需求§四·四）。
    if is_mutating_action(act):
        return {"ok": True, "needs_confirm": True, "kind": "needs_confirm",
                "reason": "这是会改变电脑状态的操作，执行前请您确认。"}
    return {"ok": True, "needs_confirm": False, "kind": "auto", "reason": ""}
