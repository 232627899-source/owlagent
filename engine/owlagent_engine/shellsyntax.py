# -*- coding: utf-8 -*-
"""命令行的词法和路径规则，供 shellscan 的几种外壳解析器共用。

这里识别字面量、选项和循环结构，规范路径并计算展开开销。
解析器负责读取当前环境、更新目录和变量、逐段扣减预算。这个模块不导入解析器。
"""
import os
import posixpath
import re
import shlex
from collections import Counter
from dataclasses import dataclass

from .shellwords import (
    Names, Segment, Word, command_name, make_word, operands, program_of, _Head, _Value, _same_long, _value_letter,
    _BOXES, _CD, _CLOSE, _COMMA, _DECLARES, _FEEDS, _FIND_RUNS, _NAME, _OPEN, _READS_NAMES, _RESERVED, _SAME_SHELL,
    _SHELL_OWN, _SUDO, _LOADERS, _UNKNOWN, _WRAPPERS,
)

_EXPORT_PROGRAMS = _SUDO | _LOADERS | {"env"}
_SHELLS = {"sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "csh", "tcsh", "fish", "su"}
_WIN_SHELLS = {"cmd", "powershell", "pwsh"}
_DASH_C = {"su", "flock", "script"}  # 这几个的 -c "命令" 前面可以先有别的参数：su 用户 -c …、flock 锁文件 -c …
_MAX_DEPTH = 4
_MAX_BRACES = 64     # 一个词最多展开成多少个（{1..99999} 这类不展开）
_MAX_SPLICE = 12000  # 变量的值接回命令里，一条命令最多总共接这么多个字（X=$X$X 会反复翻倍）；再多当算不出来
_MAX_REPEAT = 12000  # for 的名单逐个代入，最多多走这么多个字；再多就当算不出来
_MIN_REPEAT = 80     # 空循环、很短的函数体也占用重复预算
# 回灌状态从 1 开始，每回走一步。用足以容纳最大步数的位数限制向外查找的层数。
_REFEED_DEPTH = ((_MAX_REPEAT + _MIN_REPEAT - 1) // _MIN_REPEAT + 1).bit_length()


# ─────────────── 词 → 路径 ───────────────
_DRIVE = re.compile(r"^[A-Za-z]:[\\/]")
GLOB_TAIL = re.compile(r"^(?=.*[*?])[.*?!^\[\]]+$")  # *、.*、.[!.]*、?*：等于「里面全部」


def slashes(text):
    """Windows 的盘符路径换成正斜杠，别的原样（macOS / Linux 的文件名里可以真有反斜杠）。"""
    return text.replace("\\", "/") if _DRIVE.match(text) else text


def partly(cwd):
    """目录只知道一截（cd "$X/build"）。"""
    return bool(cwd) and _UNKNOWN in cwd


def resolve(word, cwd):
    """词 → 规整后的绝对路径；算不出来回 None。末尾的 /* 一类当作「整个目录」。"""
    text = word.text
    if word.opaque or not text:
        return None
    text, cwd = slashes(text), slashes(cwd) if cwd else cwd
    wiped = False
    if word.glob:
        parts = text.rstrip("/").split("/")
        while parts and GLOB_TAIL.match(parts[-1]):
            parts.pop()
            wiped = True
        text = "/".join(parts) or ("/" if text.startswith("/") else ".")
    if not text.startswith("/") and not _DRIVE.match(text + "/"):
        if not cwd or partly(cwd):
            return None
        text = posixpath.join(cwd, text)
    # 连续进入子目录时，已经规整过的长绝对路径不用再逐级拆开。
    if (text.startswith("/") or _DRIVE.match(text)) and not text.endswith("/") and "//" not in text and "/." not in text:
        p = text
    else:
        p = posixpath.normpath(text)
        p = p[1:] if p.startswith("//") else p
    if word.glob and not wiped and re.match(r"^/[^/]*[*?\[]", p):
        return "/"  # /e*、/*/：在根目录下撒网
    return p


def within(word, cwd):
    """在「只知道一截」的目录里写的相对路径 → 带上那一截的词。"""
    return make_word((_UNKNOWN * 2 if cwd is None else cwd) + "/" + (word.marked or word.text), word.glob, word.raw, word.listed)


def _cd_target(word, cwd):
    """cd 到哪。算不出来回 None；后面写死了一截的，把那一截留着。"""
    if re.match(r"[A-Za-z]:(?![\\/])", word.text):  # Windows 的 D:\a\b：反斜杠被当成转义吃掉了，按命令里原样的写法认
        return resolve(Word(word.raw), None) if _DRIVE.match(word.raw) and ".." not in word.raw else None
    if word.opaque:
        if not word.marked:
            return None
        return within(word, cwd).marked if word.edges[0][:1] not in ("", "/") else word.marked
    return within(word, cwd).marked if (not cwd or partly(cwd)) and not word.text.startswith("/") and not _DRIVE.match(word.text) else resolve(word, cwd)


# <<EOF、<<-'EOF'、<<\EOF 的 (减号, 结束记号)；<<< 也认，好整个跳过去
_DOC = re.compile(r"""<<(?:<|(-?)[ \t]*((?:[^\s;&|<>()'"\\`]|\\.|'[^'\n]*'|"[^"\n]*")+))""")
_WORD_OP = re.compile(r"\w+(?:\[[^]\n]*\])?:?[-=?+]")      # ${X:-…}、${X:+…} 这几种
_RUNS_IN_DOC = re.compile(r"\\.|\$\(|`", re.S)
# "$(cat <<'EOF' … EOF)"：整个词就是一段正文
_CAT_DOC = re.compile(r"""["]?\$\(\s*cat\s+<<-?[ \t]*(['"\\]?)([\w.-]+)['"]?[ \t]*\n((?:.*?\n)??)\t*\2\s*\)["]?""", re.S)


def _after_docs(s, i, marks, gone):
    """正文从 s[i] 起，跳到最后一个结束记号后面（EOF)" 写在一行也算）。没写结束记号的不跳：宁可当命令看；记进 gone，不再找。"""
    for one in marks:
        dash, mark = one
        end = None if one in gone else re.compile(r"^%s%s(?=\)|$)" % (r"\t*" if dash else "", re.escape(re.sub(r"['\"\\]", "", mark))), re.M).search(s, i)
        if end:
            i = end.end()
        else:
            gone.add(one)
    return i


_QUOTING = re.compile(r"""['"\\<]""")


def _balanced(s, i, close, docs=False, literal=False, level=0):
    """从 s[i]（开括号之后）找配对的收尾位置；引号里的不算。找不到＝到末尾。
    docs＝里面 <<EOF 的正文整段跳过，正文里的引号、括号都是普通字；双引号里又套一个 $(…) 时往里认。
    literal＝单引号是普通字（"${X:-it's}"）。"""
    depth, quote, marks, gone = 1, "", [], set()
    open_ch = {")": "(", "}": "{"}[close]
    docs = docs and s[i:i + 1] != "("      # $((1<<2)) 是算术
    # 首个右括号之前没有引号、转义或正文时，直接数左括号。
    # 若末尾并非连续收拢，从第一个右括号起继续逐字解析。
    if len(s) - i >= 256:
        first = s.find(close, i)
        if first < 0:
            return len(s)
        if first - i >= 128 and not _QUOTING.search(s, i, first):
            depth += s.count(open_ch, i, first)
            if first + depth <= len(s) and s.startswith(close * depth, first):
                return first + depth - 1
            i = first
    while i < len(s):
        c = s[i]
        if c == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            if c == quote:
                quote = ""
            elif docs and quote == '"' and level < _MAX_DEPTH and s.startswith("$(", i):
                end = _balanced(s, i + 2, ")", True, level=level + 1)
                i, level = (end, level) if end < len(s) else (i, _MAX_DEPTH)      # 没收尾的不往里认，也不再试
        elif c == '"' or (c == "'" and not literal):
            quote = c
        elif docs and c == "<" and (m := _DOC.match(s, i)):
            marks += [m.groups()] if m.group(2) else []
            i = m.end()
            continue
        elif marks and c == "\n":
            i, marks = _after_docs(s, i + 1, marks, gone), []
            continue
        elif c == open_ch:
            depth += 1
        elif c == close:
            depth -= 1
            if not depth:
                return i
        i += 1
    return len(s)


# ─────────────── find 与「列出来的一批名字」 ───────────────
_KILLERS = {"rm", "srm", "shred", "unlink"}
_FIND_NARROW = {"-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-newer", "-mtime",
                "-mmin", "-ctime", "-cmin", "-atime", "-amin", "-inum", "-samefile"}
_FIND_F_TESTS = {"-fstype", "-follow", "-false", "-fprint", "-fprint0", "-fprintf", "-fls", "-flags"}  # -f 开头但不是「-f 路径」


def _find_starts(words):
    """find 从哪些目录开始找。起点前面可以有开关：BSD 的 -x -E -s -d -f 路径（可以连写），GNU 的 -O3、-D 名单。"""
    starts, k = [], 0
    while k < len(words):
        w, text = words[k], words[k].text
        if not text.startswith("-"):
            if text in ("(", "!", ")"):
                break
            starts.append(w)
            k += 1
            continue
        cluster = re.match(r"-[EHLPXdsx]*f(.*)$", text, re.S)
        if text == "--" or re.fullmatch(r"-[EHLPXdsx]+|-O\d+", text):
            pass
        elif text == "-D":
            k += 1
        elif cluster and text not in _FIND_F_TESTS:
            if cluster.group(1):
                starts.append(Word(cluster.group(1), w.opaque, w.glob))
            else:
                starts += words[k + 1:k + 2]
                k += 1
        else:
            break
        k += 1
    return starts


def _find_narrowed(texts):
    """有没有按名字 / 时间筛过。取反的不算（! -name 留下.txt 是「除了它全删」）；用 -o 隔开的几支里，真动手删的每一支都得筛过。"""
    if "-empty" not in texts and _FIND_NARROW.isdisjoint(texts):
        return False
    branches, depth = [[]], 0
    for t in texts:
        depth += (t == "(") - (t == ")")
        if not depth and t in ("-o", "-or", ","):
            branches.append([])
        else:
            branches[-1].append(t)
    acting = [b for b in branches if "-delete" in b or _FIND_RUNS & set(b)] or [texts]

    def narrowed(b):
        inverted = [False]                 # 每层括号是不是被取反了
        for i, t in enumerate(b):
            flip = inverted[-1] != (i > 0 and b[i - 1] in ("!", "-not"))
            if t == "(":
                inverted.append(flip)
            elif t == ")":
                if len(inverted) > 1:
                    inverted.pop()
            elif not flip and (t == "-empty" or (t in _FIND_NARROW and i + 1 < len(b) and not GLOB_TAIL.match(b[i + 1]))):
                return True
        return False
    return all(narrowed(b) for b in acting)


def find_parts(words):
    """find 的 (起点们, 有没有筛过, 会不会删)。没写起点就是当前目录。"""
    texts = [w.text for w in words]
    kills = "-delete" in texts or (not _FIND_RUNS.isdisjoint(texts) and any(
        program_of(words[i + 1:]) in _KILLERS for i, t in enumerate(texts) if t in _FIND_RUNS))
    return _find_starts(words) or [Word(".")], _find_narrowed(texts), kills


_SAME_NAMES = {"sort", "uniq", "tac", "shuf", "cat", "tee"}     # 原样传下去，最多换个顺序
_GREPS = {"grep", "egrep", "fgrep", "rg"}
_PICK_LINES = re.compile(r"(?:\d+|\$)(?:,(?:\d+|\$))?([dp])|NR\s*([<>])=?\s*\d+")  # sed '1,5d'、sed -n '6,$p'、awk 'NR>5'：按行号挑


def _keeps_most(program, texts):
    """这道筛子是「留下大部分」（tail -n +6、grep -v、sed 1,5d）：和没筛一样重。"""
    if program in ("head", "tail"):          # head -n -5：除了最后 5 个都留下
        return bool(re.search(r"(?:^| )(?:(?:-n ?|--lines[= ])%s\d)" % ("-" if program == "head" else r"\+") + r"|^\+\d", " ".join(texts)))
    if program in _GREPS:
        return any(re.match(r"-[A-Za-z]*v", t) or _same_long(t, "--invert-match") for t in texts)
    m = next((m for m in map(_PICK_LINES.fullmatch, texts) if m), None)
    return bool(m and (m.group(1) == "d" or m.group(2) == ">"))


def _literal_names(program, args):
    """echo a b、printf '%s\\n' a b 打印出来的名字；认不出回 None。"""
    words = [w for w in args if program == "printf" or w.text not in ("-n", "-e", "-E", "-ne", "-en")]
    if program == "printf":
        words = words[1:] if words and words[0].text == "--" else words
        shape = re.sub(r"\\[nt0]", " ", words[0].text) if words else ""
        if "%" in shape:
            if re.sub(r"%s|\s", "", shape):
                return None
            words = words[1:]
        elif words:
            words = [make_word(re.sub(r"\\[nt0]", " ", words[0].marked or words[0].text), words[0].glob)]
    out = []
    for w in words:
        out += [w] if w.opaque else [Word(piece, False, w.glob) for piece in w.text.split()]
    return out


def _prints(seg):
    """这一段打印出来的是哪些路径；认不出回 None。"""
    program, args, fed = seg.program, seg.args, seg.source
    if program == "find":
        starts, narrowed, _kills = find_parts(args)
        return Names(starts, 2 if narrowed else 0, seg.cwd)
    if program in ("echo", "printf"):
        words = _literal_names(program, args)
        return Names(words, 0, seg.cwd, False) if words else None
    if program == "ls" and not args:
        return Names([Word("*", glob=True)], 0, seg.cwd, False)
    texts = [w.text for w in args]
    if program == "ls":
        flags = [t for t in texts if t.startswith("-")]
        if any(re.match(r"-[A-Za-z]*R", t) or t == "--recursive" for t in flags):
            return None
        itself = any(re.match(r"-[A-Za-z0-9]*d", t) or t == "--directory" for t in flags)
        named = operands(args)
        if named and not itself:       # ls 目录：只打印里面的名字，不带目录，接着删会删到当前目录里的同名东西
            return None
        return Names(named or [Word("*", glob=True)], 0, seg.cwd, False)
    if program == "git" and texts[:1] == ["ls-files"]:
        return Names([Word("*", glob=True)], 0, seg.cwd, False)
    if fed is None or program in _SAME_NAMES:
        return fed
    if program in _GREPS or program in ("head", "tail") or (program in ("sed", "awk") and any(map(_PICK_LINES.fullmatch, texts))):
        return fed if _keeps_most(program, texts) else Names(fed.words, max(1, fed.narrowed), fed.cwd, fed.files)
    if program in ("sed", "awk") and fed.files:
        return Names(fed.words, max(1, fed.narrowed), fed.cwd)
    return fed if fed.files else None   # 别的程序：find 的照旧往重里算；名字被改写过的不认


def _new_temp(args):
    """mktemp 造出来的地方：系统临时目录里的一个新名字，或照给的样子造。算不出来回 None。"""
    texts = [w.text for w in args]
    if any(re.match(r"-[A-Za-z]*p|--tmpdir", t) for t in texts):
        return None
    shape = operands(args)
    if shape and not any(re.match(r"-[A-Za-z]*t", t) for t in texts):
        return shape[0].marked or shape[0].text
    return "/tmp/mktemp.XXXXXX"


def option_values(words, short="", long=()):
    """这些开关带的值：(词, 从第几个字起)。认 -o 值、-o值、-sSo 值、--output 值、--output=值。"""
    out = []
    for k, w in enumerate(words):
        text = w.text
        if not text or text[0] != "-":
            continue
        if len(text) == 2:
            if text == "--":
                break
            if short and text[1] in short and k + 1 < len(words):
                out.append((words[k + 1], 0))
            continue
        if text[1:2] == "-":
            name, eq, _rest = text.partition("=")
            if name in long:
                if eq:
                    out.append((w, len(name) + 1))
                elif k + 1 < len(words):
                    out.append((words[k + 1], 0))
        elif short:
            at = _value_letter(text, short)
            if at:
                if at + 1 < len(text):
                    out.append((w, at + 1))
                elif k + 1 < len(words):
                    out.append((words[k + 1], 0))
    return out


def replace_marks(seg):
    """xargs -I{}、parallel、find -exec 里会被换成名字的记号。"""
    if not seg.wrappers & _FEEDS:
        return ("{}",) if seg.program == "find" else ()
    before = seg.words[:max(seg.at, 0)]
    marks = [w.text[k:] for w, k in option_values(before, "I", ("--replace",)) if w.text[k:]]
    if "parallel" in seg.wrappers or any(re.match(r"-[A-Za-z0-9]*i$|--replace$", w.text) for w in before):
        marks.append("{}")
    return tuple(marks)


def shell_command(words, i):
    """外壳名（第 i 个词）后面的开关走完停在哪：(有没有 -c, 有没有 -s, 停下的位置)。
    有 -c 时停下的那个词就是要跑的命令；没有时是脚本文件。-o / -O / --rcfile 各带一个值。"""
    j, code, stdin = i + 1, False, False
    while j < len(words):
        t = words[j].text
        if t in ("-", "--"):
            j += 1
            break
        if t[:1] not in ("-", "+") or len(t) < 2:
            break
        j += 1
        if t.startswith("--"):
            if t in ("--rcfile", "--init-file"):
                j += 1
            elif t == "--command":
                code = True
            continue
        code, stdin = code or (t[0] == "-" and "c" in t), stdin or "s" in t
        j += t.count("o") + t.count("O")
    return code, stdin, j


def box_start(seg):
    """docker exec / kubectl exec / ssh：从第几个词往后跑在容器或别的电脑里；不是这类程序回 -1。"""
    verbs = None if seg.called else _BOXES.get(seg.program)
    if verbs is None:
        return -1
    return next((j for j in range(seg.at + 1, len(seg.words)) if seg.words[j].text in verbs), -1) if verbs else seg.at


# 值从外面来的变量名：read x、getopts 选项 x、mapfile -t x、printf -v x、((x=…))
_READ_NAMES = re.compile(r"\b(?:read|getopts|mapfile|readarray|let|printf\s+-v)\b((?:[ \t]+[-\w:]+)+)|\(\(([^()]*)\)\)")
_READ_HINTS = _READS_NAMES | {"let", "printf", "(("}
_LOOP_NAMES = re.compile(r"\b(?:for|select)\s+([A-Za-z_]\w*)")
_SET_NAMES = re.compile(r"\b([A-Za-z_]\w*)\+?=")
_EVAL_SETS = re.compile(r"(?:^|[\s;&|(])(?:[A-Za-z_]\w*\+?=|source\s|\.\s)")      # eval 'X=…'、eval 'source …'
_SOURCES = re.compile(r"(?:^|[;&|\n({]|\b(?:then|do|else)\b)[ \t]*(?:source|\.)[ \t]")
_DEFAULT = re.compile(r"(?:[\w./@:+,-]|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*")   # ${X:-缺省} 里认得的缺省值
_PLAIN = re.compile(r"[\w./:@%^-]+")
_PLAIN_ASSIGN = re.compile(r"=([\w./:@%^-]*)(?=[ \t\n;|)]|\Z)")
_IN_QUOTES = re.compile(r'[^"\\$`]+')
_FUNCTION = re.compile(r"\(\s*\)")
_BODY = re.compile(r"\s*([{(])")
_FUNCTION_SCOPE = re.compile(r"[ \t]*(?:[A-Za-z_]\w*[ \t]*\(\s*\)[ \t]*\{|\})(?=[\s;&|]|\Z)")
_BODY_MARK = re.compile(r'''[{}\\'"<]''')
_MAX_CALLS = 4       # 函数里再调函数，最多往里走几层


def _function_end(s, start):
    # 没有引号、转义或正文时只需数花括号，否则从原位置交还完整配对规则。
    depth = 1
    for mark in _BODY_MARK.finditer(s, start):
        if mark[0] == "{":
            depth += 1
        elif mark[0] == "}":
            depth -= 1
            if not depth:
                return mark.start()
        else:
            return None
    return len(s)


def _body_words(text):
    """函数体开头由普通词和分号组成的部分。只记原词和位置，调用时仍逐段处理。"""
    out, pos = [], 0
    while pos < len(text) and len(out) < 128:
        while pos < len(text) and text[pos] in " \t":
            pos += 1
        word = _PLAIN.match(text, pos)
        if not word or not text.startswith(";", word.end()):
            break
        out.append((word.group(), word.end()))
        pos = word.end() + 1
    return out


# 这类函数体只含单词加分号。只要可能改变外壳状态、读名单或启动内层命令，就逐段解析。
_BODY_STATE = (_SHELLS | _WIN_SHELLS | _CD | _READS_NAMES | _DECLARES |
               {"eval", "trap", "set", "shift", "unset", "find", "let", "source", ".", "done", "for", "select"})


def _body_literals(text, words):
    if not words or text[words[-1][1] + 1:].strip(" \t"):
        return ()
    out = []
    for name, _end in words:
        if out and out[-1][0] == name:
            out[-1] = name, out[-1][1], out[-1][2] + 1
            continue
        head = _Head([Word(name)])
        if head.at != 0 or head.program in _BODY_STATE or _CMD_CD.match(name):
            return ()
        out.append((name, head.program, 1))
    return tuple(out)



class _Function:
    """命令里自己定义的函数。cwd＝定义它时在哪；done＝被调用过、已经走过一遍。"""
    __slots__ = ("name", "text", "cwd", "done", "words", "literals")

    def __init__(self, name, text, cwd):
        self.name, self.text, self.cwd, self.done = name, text, cwd, False
        self.words = _body_words(text)
        self.literals = _body_literals(text, self.words)


@dataclass
class _LiteralOutput:
    """一个独立的字面量命令。仅在当前解析内复用语法，每次返回全新的词、名单和段。"""
    text: str
    cwd: str | None
    words: tuple
    output: tuple
    narrowed: int
    files: bool

    def names(self):
        return Names([Word(**fields) for fields in self.output], self.narrowed, self.cwd, self.files)

    def segment(self):
        words = [Word(**fields) for fields in self.words]
        return Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=_Head(words))


def _spliced(value, mark, budget):
    """每次展开单独计长。预算不足时仍按原长度规则处理。"""
    budget[1] -= len(value or "")
    return _UNKNOWN + mark + _UNKNOWN if value is None or (budget[1] < 0 and len(value) > 20) else value



# 只读分析中的字面量行。动态词、引号、拼接、赋值和管道继续逐字处理。
_LINE = re.compile(r"[ \t]*([\w./:@%^-]+(?:[ \t]+[\w./:@%^-]+)*)(?:[ \t]+<[ \t]+<\(([\w./:@%\- \t]+)\))?[ \t]*([;|&\n]|\Z)")
_QUOTED_END = re.compile(r"[ \t]*([\w./:@%^-]+(?:[ \t]+[\w./:@%^-]+)*)[ \t]+('[^'\n]*')[ \t]*([;|])")
_PLAIN_PREFIX = re.compile(r"""[ \t]*([\w./:@%^-]+(?:[ \t]+[\w./:@%^-]+)*)[ \t]+(?=["$`])""")
_SIMPLE_FIELDS = re.compile(r"[\w./:@%\- \t\n]+")
_PLAIN_ARGS = re.compile(r"[\w./:@%!^\- \t]+")
_BRACE_WORD = re.compile(r"[\w./:@%^{},-]+")
_WRAPPER_FIELDS = re.compile(r"[\w./:@%^\-= \t]+")
_FIELD = re.compile(r"[^ \t]+")
_VARIABLE_FIELD = re.compile(r"[\w./:@%^-]+|~/[\w./:@%^-]*|\$[A-Za-z_][A-Za-z0-9_]*(?:[:/][\w./:@%^-]*)?")
_LITERAL_GROUP = re.compile(r"[ \t]*(?:do[ \t]+)?(?:for|select)[ \t]+(%{0,2}[A-Za-z_]\w*)[ \t]+in[ \t]*\([A-Za-z0-9_]+(?:[ \t]+[A-Za-z0-9_]+)*\)")
_ASSIGN_LINE = re.compile(r"[ \t]*(([A-Za-z_][A-Za-z0-9_]*)=(\w*))[ \t]*;")
_READ_LOOP = re.compile(r"[ \t]*(?:do[ \t]+)?(?:while|until)[ \t]+read[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*;")
_LAST_VARIABLE = re.compile(r'\$([A-Za-z_][A-Za-z0-9_]*);|"([\w./:@-]*)\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])([\w./:@-]*)";')
_LINE_EFFECTS = (_BODY_STATE - _READS_NAMES - {"for", "select", "done"}) | _DASH_C | {"env", "printf"}


def _read_targets(seg):
    return [n for w in operands(seg.args) for n in _NAME.findall(w.text)[:1] if w.text.startswith(n)]


def _loop_start(words):
    k = repeats = 0
    while k < len(words) and (words[k].text in _RESERVED or words[k].text == "time"):
        repeats += words[k].text in ("while", "until")
        k += 1
    return k, repeats, words[k].text if k < len(words) else ""



def _literal_line(words, cwd, windows):
    """只保留不需要里层外壳和目录变更的普通语法。循环和读取名字的状态仍逐次推进。"""
    words = _literal_args(words) if len(words) >= 256 else [Word(text, raw=text, marked=text) for text in words.split()]
    head = _Head(words)
    seg = Segment(words, cwd=cwd, shell_cwd=cwd, _head=head)
    if (head.at < 0 or head.dirs or head.wrappers & {"parallel", "watch"} or head.program in _LINE_EFFECTS
            or any(command_name(text) in _NESTED for text in {w.text for w in words})
            or (windows and _CMD_CD.match(" ".join(w.raw for w in words)))):
        return seg, None, None, None
    same = head.wrappers <= _SAME_SHELL
    reads = _read_targets(seg) if same and head.program in _READS_NAMES else None
    loop = _loop_start(words)
    return seg, head.text if same and "command" not in head.wrappers else None, reads, loop




# 连续重复的平直语句。只考虑无重定向、无管道、无分组、无转义的整段输入。
# 引号内也不许有分隔符，避免截断一个词。先按完整语法走，状态相同才复用。
_FLAT = re.compile(r'(?:[\w \t.$@=:/;&-]|"[\w ./:-]*"|@\{[\w=]+\})+')
_FLAT_VAR = re.compile(r'\$([a-zA-Z_]\w*)')
_FLAT_CD = re.compile(r'(?i:cd)[ \t]+(\w[\w-]*)[;&][ \t]*')


def _cycle(s, ends):
    """返回重复语句的第一个完整边界和周期。文字不同一律交回常规解析。"""
    if not 256 <= len(s) <= 1_000_000 or not any(c in s for c in ends):
        return -1, 0
    width = (s + s).find(s, 1)
    if width > 256 or len(s) < width * 4 or not _FLAT.fullmatch(s[:width]):
        return -1, 0
    if s[width - 1] in ends:
        return 0, width
    return min(s.index(c) for c in ends if c in s) + 1, width


def _flat_state(p):
    """仅在完整的词和语句边界比较。变量须为简单标量，名单、陷阱和函数逐个走。"""
    if (p.start is not None or p.started or p.seg.words or p.seg.writes or p.seg.reads
            or p.redirect or p.herestring or p.heredocs or p.piped or p.source or p.refeed
            or p.loops or p.scopes or p.repeats or p.function or p.functions or p.defined
            or p.traps or p.trapped or p.ran_traps or p.loaded or p.params or p._literal_list
            or p.unset_unknown or p.later or p.cmd.env.open or p.cmd.out or p.dirs or p.cmd.stack
            or len(p.assigned) > 64 or p.cmd.budget[0] != _MAX_STEPS):
        return None
    if any(isinstance(v, _Value) and (v.glob or v.items is not None or v.listed is not None)
           for v in p.assigned.values()):
        return None
    return (p.cwd, p.oldcwd, p.unsure, p.fetched, p.group, p.cmd.cwd, p.cmd.meant,
            dict(p.assigned), dict(p.cmd.env.own), dict(p.cmd.env), dict(p.cmd.drives), p.budget[0])


def _repeat_flat(p, i, width, prior):
    state = _flat_state(p)
    if state is None:
        return i, -1, None
    snap = (state, len(p.segments), len(p.nested), p.budget[1])
    if prior is None or prior[0] != state:
        return i, i + width, snap
    lines, nested = p.segments[prior[1]:], p.nested[prior[2]:]
    used = prior[3] - p.budget[1]
    count = (len(p.s) - i) // width
    if used:
        count = min(count, p.budget[1] // used)
    # 不合并命令。每份词、子命令和目录均交给后续规则，并按实际展开累计预算。
    if (count <= 0 or not lines or any(seg.box or seg.source or seg.writes or seg.reads
            or any(w.listed is not None for w in seg.words) for seg in lines)
            or any(ctx.box or ctx.items or ctx.marks or ctx.steps or ctx.fed or ctx.fetched
                   or (inner and not _PLAIN.fullmatch(inner)) for inner, _, ctx in nested)):
        return i, -1, None
    p.segments.extend(lines * count)
    p.nested.extend(nested * count)
    if used:
        p.budget[1] -= count * used
    p.pos = i + count * width - 1
    p.new_segment()
    return p.pos + 1, -1, None


def _literal_args(text):
    """整段只含普通参数、成对空引号或 find 的 {}、转义括号和分号。保留原词、次序和重复次数。"""
    # 不能混用两种引号，内层引号可能本来就是参数内容。
    quote = '""' if '""' in text else "''" if "''" in text else ""
    if quote:
        if not _SIMPLE_FIELDS.fullmatch(text.replace(quote, "")):
            return ()
    elif not _PLAIN_ARGS.fullmatch(text):
        if ("{}" not in text and "\\" not in text) or not _PLAIN_ARGS.fullmatch(
                text.replace("{}", "x").replace("\\;", "x").replace("\\(", "x").replace("\\)", "x")):
            return ()
    fields = text.split()
    def word(raw):
        value = raw.replace(quote, "") if quote else raw.replace("\\", "")
        return Word(value, raw=raw, marked=value)
    seen = {raw: word(raw) for raw in set(fields[:128])}
    if len(fields) <= 128 or set(seen).issuperset(fields):
        return list(map(seen.get, fields))
    return [seen.get(raw) or word(raw) for raw in fields]


def _plain_braces(text):
    return text.replace(_OPEN, "{").replace(_COMMA, ",").replace(_CLOSE, "}")


def _expand_braces(text):
    out, todo = [], [text]
    while todo and len(out) + len(todo) <= _MAX_BRACES:
        cur = todo.pop(0)
        close = cur.find(_CLOSE)
        start = cur.rfind(_OPEN, 0, close) if close >= 0 else -1
        if start < 0:
            out.append(cur)
            continue
        inner = cur[start + 1:close]
        if _COMMA not in inner:  # {} 或 {1..3}：原样留着
            todo.insert(0, cur[:start] + "{" + inner + "}" + cur[close + 1:])
            continue
        todo[0:0] = [cur[:start] + part + cur[close + 1:] for part in inner.split(_COMMA)]
    return [_plain_braces(t) for t in out + todo]


# ─────────────── Windows 的 cmd 与 PowerShell ───────────────
# 只挑出删东西和复制、移动的命令，换算成等价的 rm、cp、mv 那一段交出去：删主目录、盘根、桌面，往系统目录里写该怎么判，cmdrules 里只有一份规则。
# 路径统一成正斜杠的绝对路径（C:/Users/我）。算不出来的部分照旧用 _UNKNOWN 夹着。
_SPACE = "\ue004"                                 # 变量展开出来的路径里的空格：不拿它断词
_HOLE = _UNKNOWN + "x" + _UNKNOWN
_POSIX_OVERHEAD = 100
_MAX_STEPS = 60000                                # 循环逐个代入，一条命令最多走这么多个字
_DELETE_WORDS = ("rd", "rmdir", "del", "erase", "ri", "rm", "remove-item")
_DELETE_METHOD = "::delete"
_DELETE_PARTS = _DELETE_WORDS + (_DELETE_METHOD,)
_DELETES = re.compile(r"\b(?:" + "|".join(map(re.escape, _DELETE_WORDS)) + r")\b|" + re.escape(_DELETE_METHOD) + r"\b", re.I)
_CMD_DELETES = {"rd", "rmdir", "del", "erase", "rm"}
_CMD_SPLIT = _CMD_DELETES - {"rm"}
_CMD_LEADS = {"if", "else", "call", "start", "sudo", "gsudo", "psexec"}      # 后面还跟着一条命令
_CMD_APART = {"start", "sudo", "gsudo", "psexec"}                          # 后面那条在另一个进程里跑，cd 多半带不回来
_CMD_ASKS = {"if", "i", "not", "exist", "defined", "errorlevel", "cmdextversion", "==", "equ", "neq", "lss", "leq", "gtr", "geq"}      # 它们后面跟的是条件里的词，不是命令
_COPIES = {"copy", "xcopy", "robocopy", "move"}
_CMD_GLUED = re.compile(r"(?:rd|rmdir|del|erase|cd|chdir|pushd)(?=[/\\.\"])|(?:start|if|copy|move|(?:cmd|powershell|pwsh|xcopy|robocopy)(?:\.exe)?)(?=/)", re.I)
_GIT_SHELL = re.compile(r"[\\/](?:(?:portable)?git|msys\d*|cygwin\d*)[\\/](?:usr[\\/])?bin[\\/]\w+(?:\.exe)?$", re.I)      # 写全了路径，看得出不是 WSL 的 bash
_CMD_CD = re.compile(r"[\s@]*(cd|chdir|pushd)(?=[\s/\\.\",;=]|$)(.*)", re.I | re.S)
# cd 后面不是给 cmd 写的目录：$X、~、-、单引号、/c/Users（Git Bash 的写法）；光一个 C: 是打印那个盘的当前目录
_NOT_CMD_DIR = re.compile(r"[\s,;=\"]*(?:$|[~-]|/[^\s\"]|[a-z]:[\s\"]*$|.*[$`'{])", re.I | re.S)
_CMD_CD_DRIVE = re.compile(r"^[\s,;=]*/d(?:[\s,;=]+|(?=[\"\\/]|[a-z]:))", re.I)       # cd /d：连盘一起换
_CMD_SWITCHES = re.compile(r"(?:/(?:a:?[-rhsaiol]+|[a-z?]))+", re.I)
# rd、del 的参数，引号还留着：引号外面的 / 才是开关，它前后可以直接粘着路径（/q"C:\a b"、"C:\a b"/s/q、C:\a\b/s）
_CMD_ARG = re.compile(r'(?:"[^"]*"?|[^\s,;="])+')
_CMD_HEAD = re.compile(r'(?:/(?:a:?[-rhsaiol]+|[a-z?]))+(?=$|["\\.]|[a-z]:[\\/])', re.I)
_CMD_TAIL = re.compile(r'((?:"[^"]*"|[^/"])*?)((?:/[sqfp])+)', re.I)
_CMD_RUNS = re.compile(r"(?:[\s,;=\"]*/{1,2}(?![ckr])[a-z](?::\w+)?)*[\s,;=\"]*/{1,2}[ckr][\s,;=]*(.*)", re.I | re.S)      # Git Bash 里要写成 //c
_CMD_VAR = re.compile(r"([%!])([A-Za-z_][\w() .-]*)(?::([^%!\n]*))?\1")
_CMD_FOR = re.compile(r"for((?:\s*/[dlrf])*)(?:\s+|(?=\"))(?:(\"[^\"]*\"(?=\s*%)|(?:%[^%\s]+%|[^\s%(])+(?=\s))\s*)?%%?([A-Za-z])\s+in\s*\(", re.I)
_CMD_DO = re.compile(r"\s*do\b\s*", re.I)
# 整条就是 PowerShell 的写法（外面没套 powershell -Command）：开头是 动词-名词、$变量 =、[类型] 这些，或者里面有 Remove-Item、$_
_PS_PREFIX = re.compile(r"\s*(?:\$[\w:{}]+\s*[=|]|\[[\w.]+\]|&\s*\{|(?:if|foreach|try|while)\s*[({]|for\s*\(\s*\$|(?:gci|gi|gc|sl|ri)\s"
                       r"|\(?(?:get|set|new|clear|push|join|split|test|write|start|invoke|resolve|copy|move)-[a-z]+\b)", re.I | re.S)
_LOOKS_PS = re.compile(_PS_PREFIX.pattern + r"|(?!.*\b(?:powershell|pwsh)\b).*?(?:\$_\b|\b(?:foreach|where)-object\b|\bremove-item\b"
                       r"|;\s*(?:ri|(?:rm|rd|rmdir|del|erase)\b[^;|&]*\s-(?:rec|fo))\w*\b)", re.I | re.S)
_LOOKS_SH = re.compile(r"[$`';]|\(\)")             # 给 bash 写的：那里面的 rm 上面按 sh 拆的一遍已经看过


class _Env(dict):
    """%名字%、$env:名字 的值。fold＝名字不分大小写（Windows）；open＝前面读进来过文件，没见过的名字是算不出来，不是空的。"""
    fold, open = True, False

    def __init__(self, values=()):
        super().__init__(values)
        self.own = {}                                              # 命令里赋的，名字照原样写：传给 bash 时它分大小写

    def copy(self):
        out = _Env(self)
        out.fold, out.open, out.own = self.fold, self.open, dict(self.own)
        return out

    def put(self, name, value):
        self[name.upper() if self.fold else name] = self.own[name] = value

    def look(self, name):
        """没有这个变量回 None。"""
        return self.get(name.upper() if self.fold else name, _HOLE if self.open else None)

    def not_in_wsl(self):
        """命令里设的名字，哪些进不了 WSL。WSLENV 里点了名的能进去；后面带 /w 的只管从 WSL 往外传。"""
        listed = [one.partition("/") for one in (self.look("WSLENV") or "").split(":")]
        return set(self.own) - {name for name, _slash, flags in listed if "w" not in flags.lower()}


def windows_path(text, cwd, windows=True):
    """Windows 上写的路径 → 规整后的绝对路径（正斜杠）；算不出来回 None。.. 退到盘根为止，名字末尾的点和空格系统会丢掉。
    \\\\?\\C:\\、\\\\localhost\\C$ 就是 C:\\；\\\\主机\\共享 按挂载点 /media/主机/共享 算；\\\\wsl$\\系统 里的是 Linux 的路径。"""
    p, here = text.replace("\\", "/"), (cwd or "").replace("\\", "/")
    linux = None
    if p.startswith("//"):
        p = p if windows else re.sub(r"^//+", "/", p)
        p = re.sub(r"^//[?.]/(?:unc/|(?=[a-z]:))", lambda m: "//" if m.group()[4:] else "", p, flags=re.I)
        p = re.sub(r"^//(?:localhost|127\.0\.0\.1|\.)/([a-z])\$(?=/|$)", r"\1:", p, flags=re.I)
        linux = re.match(r"//wsl(?:\$|\.localhost)/[^/]+", p, re.I)
        p = (p[linux.end():] or "/") if linux else "/media/" + p[2:] if re.match(r"//[^/]", p) else p
    root = here[:2] if _DRIVE.match(here + "/") else ""
    if re.match(r"[A-Za-z]:", p):
        drive, rest = p[:2], p[2:]
        if rest and rest[0] != "/" and drive.lower() == root.lower():      # C:名字：那个盘的当前目录里的
            rest = here[2:] + "/" + rest
    elif p.startswith("/"):
        drive, rest = "" if linux or p.startswith("/media/") else root or ("C:" if windows and not here else ""), p
    elif not here:
        return None
    else:
        drive, rest = root, here[len(root):] + "/" + p
    # 绝对路径的每段都非空、不以点或空格结尾时，下方逐段规整不会改变它。
    # 连续 cd 到子目录时，避免为整条越来越长的路径反复建列表。
    if rest.startswith("/") and not rest.endswith(("/", ".", " ")) and "//" not in rest and "./" not in rest and " /" not in rest:
        return drive + rest
    out = []
    for part in rest.split("/"):
        part = part.rstrip(" .") or part.strip()
        if part == "..":
            del out[-1:]
        elif part.strip("."):
            out.append(part)
    return drive + "/" + "/".join(out)


_ARGV_PART = re.compile(r"""[^\s\\"']+|\s+|\\+["']?|["']""")


def _argv(text, quotes='"'):
    """Windows 的程序自己拆参数的规矩：引号里的空白不拆，\\" 是一个双引号。quotes＝哪些算引号：Git Bash 的程序单引号也认。"""
    if not any(q in text for q in quotes):
        return text.split()
    out, buf, quoted = [], None, ""
    for m in _ARGV_PART.finditer(text):
        part = m.group()
        if not quoted and part.isspace():
            if buf is not None:
                out.append("".join(buf))
            buf = None
            continue
        if buf is None:
            buf = []                           # 空引号也占一个参数
        mark = part[-1]
        if mark in "\"'" and mark in quotes and quoted in ("", mark):
            count = len(part) - 1              # 引号前连续的反斜杠，两两折成一个
            buf.append("\\" * (count // 2))
            if count % 2:
                buf.append(mark)
            else:
                quoted = "" if quoted else mark
        else:
            buf.append(part)
    if buf is not None:
        out.append("".join(buf))
    return out


_PS_VALUED = ("executionpolicy ep ex windowstyle version inputformat outputformat configurationname psconsolefile workingdirectory wd settingsfile custompipename").split()


def _ps_code(words):
    """powershell 后面的开关走完，剩下的就是要跑的代码。跑脚本文件的、编码过的看不见内容，回空串。"""
    k, lead = 0, ""
    while k < len(words) and words[k][:1] in ("-", "/") and len(words[k]) > 1:
        name = words[k][1:].lower()
        if "command".startswith(name) or name in ("commandwithargs", "cwa"):
            k += 1
            break
        if "file".startswith(name) or name in ("e", "ec", "enc") or (len(name) > 1 and "encodedcommand".startswith(name)):
            return ""
        if name == "wd" or (len(name) > 1 and "workingdirectory".startswith(name)):      # 先换到那个目录再跑
            lead = "Set-Location '%s'; " % " ".join(words[k + 1:k + 2]).replace("'", "''")
        k += 2 if any(full.startswith(name) for full in _PS_VALUED) else 1
    return lead + " ".join(words[k:])


_WSL_TAKES = {"-d", "--distribution", "-u", "--user", "--cd", "--shell-type"}      # wsl 后面带一个值的开关
_QUOTED_IN_WSL = re.compile(r"[\s'\"\\;&|<>()`]")


def _after_wsl(words):
    """wsl 自己的开关走完，剩下的就是在 WSL 里跑的命令。"""
    k = 1
    while k < len(words) and (words[k][:1] == "-" or words[k] == "~"):
        if words[k] in ("--", "-e", "--exec"):
            return words[k + 1:]
        k += 2 if words[k] in _WSL_TAKES else 1
    return words[k:]


def _quoted_tail_sizes(line):
    """无引号时 _argv 按空白拆词。只需计步的外层命令，按词从后向前累计，避免反复转义整个后缀。"""
    if '"' in line or "'" in line or _SPACE in line:
        return {}
    sizes, length = {}, 0
    for token in reversed(list(re.finditer(r"\S+", line))):
        word = token.group()
        length += len(shlex.quote(word)) + bool(length)
        sizes[token.start()] = (word, length)
    return sizes


def _mentioned(names, cmd):
    """这些变量除了赋值那一处，命令里还有没有别的地方提到。"""
    times = Counter(re.findall(r"\w+", cmd.lower())) if names else {}
    return any(times.get(name.lower(), 0) != 1 for name in names)


_LITERAL_ARGS = re.compile(r"[\w./:@%^-]+(?:[ \t]+[\w./:@%$^-]+)*")
_NESTED = _SHELLS | _WIN_SHELLS | _DASH_C | {"find", "eval", "env"}


def _repeat_end(text, i, unit):
    """从当前位置起，只计算连续且完整重复的字面量，不跨过间隔或未收完的词。"""
    width = len(unit)
    if not width:
        return i
    if width <= 512 and len(text) - i >= 16 * width:
        block = unit * 16
        while text.startswith(block, i):
            i += len(block)
    while text.startswith(unit, i):
        i += width
    return i


def _literal_key(text, ctx, syntax, in_environment):
    """单条内层命令，参数最多有一处普通变量。主目录、运行时变量和可能拆词的值仍逐次解析。"""
    if (ctx.windows or ctx.fed or ctx.fetched or ctx.marks or ctx.items is not None or ctx.box is not None
            or ctx.steps is not None or type(text) is not str or len(text) > 128):
        return None
    # 只复用本层同一段文字的词法信息。变量取值、来源、上下文和展开预算仍逐次核对。
    entry = syntax.get(text)
    if entry is False:
        return text, ""
    if entry is None:
        if not _LITERAL_ARGS.fullmatch(text):
            return None
        if "$" not in text:
            if len(syntax) < 16:
                syntax[text] = False
            return text, ""
        match = _NAME.match(text, text.index("$") + 1)
        if not match or text.count("$") > 1:
            return None
        entry = match.group(), bool(_READ_NAMES.search(text) or _LOOP_NAMES.search(text))
        if len(syntax) < 16:
            syntax[text] = entry
    name, may_read = entry
    if name in ctx.assigned:
        value = ctx.assigned[name]
        if type(value) not in (str, _Value) or len(value) > 128 or (value and not _PLAIN.fullmatch(value)):
            return None
        if isinstance(value, _Value) and (value.glob or value.listed is not None or value.items is not None):
            return None
    elif (ctx.loaded or name in _SHELL_OWN or name in ("HOME", "PWD", "OLDPWD") or in_environment(name)
          or may_read):
        return None
    else:
        value = ""
    return (text, str(value)) if ctx.budget[1] >= len(value) else None


def _literal_fields(parts):
    """只记录完整解析过的普通词。所有引出子命令、名单或操作符的写法继续走完整解析。"""
    if len(parts) != 1:
        return None
    seg = parts[0]
    wrapper = seg.at < 0 and len(seg.words) == 1 and seg.words[0].text in _WRAPPERS
    if ((not wrapper and (seg.at != 0 or seg.wrappers)) or seg.envs is not None or seg.called or seg.reads or seg.writes
            or seg.piped or seg.inside or seg.source is not None or seg.box is not None or seg.program in _CD):
        return None
    if any(w.opaque or w.glob or w.listed is not None or w.windows or w.whole or command_name(w.text) in _NESTED for w in seg.words):
        return None
    return tuple((w.text, False, False, w.raw, w.marked) for w in seg.words)



_LOOP_SCRIPT = re.compile(r"""[A-Za-z0-9_./:; '"\t$-]+""")


def _closed_loop(text, here, ctx, previous=None):
    """只复用本次拆词中已经耗尽重复预算的内层循环。没有继承变量、外部输入、目录展开或名单。"""
    if (ctx.windows or ctx.budget[0] > 0 or type(ctx.budget) is not list or ctx.assigned or ctx.loaded
            or ctx.params or ctx.box is not None or ctx.fed or ctx.fetched or ctx.peek or ctx.items is not None
            or ctx.marks or ctx.steps is not None or ctx.turns or ctx.other or ctx.old
            or (here is not None and type(here) is not str) or type(text) is not str or len(text) > 2048):
        return None
    # 只复用上一条相同脚本的变量名，每次重新核对当前环境。
    if previous and previous[0] == text:
        names = previous[4]
    else:
        if not text.startswith(("for ", "select ")) or not _LOOP_SCRIPT.fullmatch(text):
            return None
        names = frozenset(_LOOP_NAMES.findall(text))
        if re.search(r"\$(?![A-Za-z_])", text) or not names.issuperset(_FLAT_VAR.findall(text)):
            return None
    if any(name in os.environ or name in _SHELL_OWN or name in ("HOME", "PWD", "OLDPWD") for name in names):
        return None
    return text, here, ctx.host, ctx.params is None, names, tuple(ctx.budget)


def _plain_loops(parts):
    return bool(parts) and not any(
        seg.box is not None or seg.source is not None or seg.reads or seg.writes or seg.piped or seg.called
        or seg.program in _CD or seg.wrappers or seg.program in _WIN_SHELLS
        or (seg.envs and seg.envs != [{"assigned": {}, "loaded": False}])
        or any(w.listed is not None for w in seg.words) for seg in parts)
