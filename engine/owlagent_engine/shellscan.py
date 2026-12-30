# -*- coding: utf-8 -*-
"""把一条 shell 命令拆成「一段一段的词」（只看不跑）。

安全闸 fsafety 原先只有正则：正则认得「rm -rf /etc」，认不出「rm -rf -- /」「rm -rf build /」「rm -rf "$HOME"」——
要看清一条命令到底冲着哪个路径去，得先按 shell 的规矩把引号、反斜杠、变量、花括号拆开。这里只做拆，不下结论；
判断哪些路径碰不得在 cmdrules 里，正则照旧保留作底线。

认的写法：单双引号、反斜杠、$'..'、$HOME / ${NAME} / ${NAME:-缺省} / 命令里自己赋过值的变量和数组、~、花括号展开、; & | 换行 ( ) 分段、
重定向、命令替换与进程替换、<<EOF 正文、sh -c "…" / eval / find -exec 里套着的命令、for 的名单（逐个代进去各走一遍）、
命令里自己定义的函数（调用时按给的参数走一遍）、trap '…' EXIT（按外壳退出时的目录和变量走一遍）。
没加引号的变量照外壳的规矩：空的整个消失，带空白的拆成几个词。
当前目录跟着 cd / pushd / popd 走（每一段记着自己在哪个目录里跑），env -C 目录 只换那一段的；$PWD、$(pwd)、~+ 都按那时的目录算。
另起的外壳（sh -c、xargs sh -c、bash <<'EOF'）只拿得到导出过的变量：OUT=dist; bash -c 'rm -rf $OUT/*' 里的 $OUT 是空的。
前面有 sudo 的，清不清变量要看这台电脑的 sudoers，这里看不见：清掉算一遍，照传算一遍，取更重的。
写了 -E、--preserve-env，或者变量写在 sudo 后面的，就是传进去了。
cmd、PowerShell 里设的变量进不了 WSL，写进 WSLENV 的除外。写明 wsl 的按没传进去算；只写 bash 的，看不出是 WSL 的还是 Git 自带的，也是两种都算。
算不出来的（命令替换的结果、read 读来的变量、source 之后没见过的变量、unset 之后又 source 过的变量）标成 opaque，由调用方按「不知道」处理，绝不当成安全；
它前后写死的字留在 Word.edges 里，"$X/build"、dist/$V 这种看得出删的是哪一类东西。

最外层在 Windows 上是 cmd，不是 sh：双引号里的 $ 原样交给里层，单个 & 是「接着跑下一条」。里层（bash -c 的内容）一律按 sh。
cmd 和 PowerShell 自己的删除写法（rd /s、del /s、Remove-Item）和复制、移动（copy、xcopy、robocopy、move、Copy-Item、Move-Item）
另有一遍拆法，在文件后半截：换算成等价的 rm、cp、mv 交出去，规则只留一份。
"""
import os
import posixpath
import re
import shlex
import sys
from collections import Counter
from dataclasses import dataclass, field

from .pathfold import fold
from .shellwords import (
    Names, Segment, Word, base_name, command_name, make_word, operands, program_index, program_of, unknown_word,
    _Head, _Value, _handed_in, _kept_by_sudo, _loads_more, _same_long, _value, _value_letter, _without,
    _ASSIGN, _BLANKS, _BOXES, _CD, _CLOSE, _CLOSERS, _COMMA, _DECLARES, _FEEDS, _FETCHERS, _FIND_RUNS,
    _NAME, _NOT_SURE, _OPEN, _PLACEHOLDERS, _READS_NAMES, _RESERVED, _SAME_SHELL, _SHELL_OWN, _SUDO_KEEPS, _SUDO, _LOADERS,
    _UNKNOWN, _WRAPPERS,
)
from .shellsyntax import (
    _EXPORT_PROGRAMS, _SHELLS, _WIN_SHELLS, _DASH_C, _MAX_DEPTH, _MAX_BRACES, _MAX_SPLICE, _MAX_REPEAT, _MIN_REPEAT,
    _REFEED_DEPTH, _DRIVE, GLOB_TAIL, slashes, partly, resolve, within, _cd_target, _DOC, _WORD_OP, _RUNS_IN_DOC,
    _CAT_DOC, _after_docs, _balanced, _KILLERS, _FIND_NARROW, _FIND_F_TESTS, _find_starts, _find_narrowed, find_parts,
    _SAME_NAMES, _GREPS, _PICK_LINES, _keeps_most, _literal_names, _prints, _new_temp, option_values, replace_marks,
    shell_command, box_start, _READ_NAMES, _READ_HINTS, _LOOP_NAMES, _SET_NAMES, _EVAL_SETS, _SOURCES, _DEFAULT,
    _PLAIN, _PLAIN_ASSIGN, _IN_QUOTES, _FUNCTION, _BODY, _FUNCTION_SCOPE, _BODY_MARK, _MAX_CALLS, _function_end,
    _body_words, _BODY_STATE, _body_literals, _Function, _LiteralOutput, _spliced, _LINE, _QUOTED_END, _PLAIN_PREFIX,
    _SIMPLE_FIELDS, _PLAIN_ARGS, _BRACE_WORD, _WRAPPER_FIELDS, _FIELD, _VARIABLE_FIELD, _LITERAL_GROUP, _ASSIGN_LINE,
    _READ_LOOP, _LAST_VARIABLE, _LINE_EFFECTS, _read_targets, _loop_start, _literal_line, _FLAT, _FLAT_VAR, _FLAT_CD,
    _cycle, _flat_state, _repeat_flat, _literal_args, _plain_braces, _expand_braces, _SPACE, _HOLE, _POSIX_OVERHEAD,
    _MAX_STEPS, _DELETES, _DELETE_PARTS, _CMD_DELETES, _CMD_SPLIT, _CMD_LEADS, _CMD_APART, _CMD_ASKS, _COPIES, _CMD_GLUED,
    _GIT_SHELL, _CMD_CD, _NOT_CMD_DIR, _CMD_CD_DRIVE, _CMD_SWITCHES, _CMD_ARG as _CMD_ARG, _CMD_HEAD, _CMD_TAIL, _CMD_RUNS,
    _CMD_VAR, _CMD_FOR, _CMD_DO, _PS_PREFIX, _LOOKS_PS, _LOOKS_SH, _Env, windows_path, _ARGV_PART, _argv, _PS_VALUED,
    _ps_code, _WSL_TAKES, _QUOTED_IN_WSL, _after_wsl, _quoted_tail_sizes, _mentioned, _LITERAL_ARGS, _NESTED,
    _repeat_end, _literal_key, _literal_fields, _LOOP_SCRIPT, _closed_loop, _plain_loops,
)
from .shellwindows import (
    _Piece, _CMD_REDIRECT, _CMD_HEAD_WORD, _CMD_SPECIAL, _CMD_CONTROL, _CMD_CHUNK, _SIMPLE_CMD, _SIMPLE_CD,
    _CMD_LITERAL, _literal_cmd_cost, _cmd_delete_words, _cmd_close, _PS_SWITCHES, _PS_TAKES, _PS_REMOVES,
    _CMD_ACTIONS, _PS_COPIES, _PS_FLAG, _PS_LISTS, _PS_SAME, _PS_CD, _PS_EACH, _PS_WHERE, _PS_PASSES,
    _PS_FOLDERS, _PS_NAME, _PS_SET, _PS_FOREACH, _PS_TYPE, _PS_REDIRECT, _PS_COMES_LATER, _PS_KEY, _PS_SPLAT,
    _PS_SETS, _PS_CHANGES, _PS_PARAMS, _items, _ps_option, _PS_SPACE, _PS_SPACE_LINES, _PS_NEXT, _PS_SINGLE,
    _PS_PART, _PS_COMMA, _PS_STRING, _PS_MEMBER, _PS_BARE, _ps_state,
    _Items as _Items,
)

_OLD_BASH = sys.platform == "darwin"  # macOS 自带的 bash 3.2：$(…) 里有 <<EOF 正文时，正文里落单的 ) 会被当成收尾，后面的真会跑


def _home():
    return os.path.expanduser("~")


def _box_cwd(seg, start, end):
    """容器里的命令从哪个目录开始：-w 给的；没给是镜像自己定的，不知道。ssh 过去落在主目录。"""
    if seg.program == "ssh":
        return _home()
    given = [w.text[k:] for w, k in option_values(seg.words[start + 1:end], "w", ("--workdir",))]
    return given[-1] if given and given[-1].startswith("/") else None


# ─────────────── 拆 ───────────────
class _Loop:
    """正在走的一个循环。values＝for 名单里还没代进去的，倒序存放便于从末尾取；start＝循环体从哪开始；marks、state＝进来之前的样子（要整个重走时退回去）。"""
    __slots__ = ("name", "values", "start", "again", "marks", "refed", "state")

    def __init__(self, name, values, start, again, marks, refed, state):
        self.name, self.values, self.start, self.again, self.marks, self.refed, self.state = name, values, start, again, marks, refed, state


@dataclass(frozen=True)
class _Positional:
    """位置参数在收词时取快照，内层读取时才包装成独立的变量值。"""
    fields: tuple

    def values(self):
        out = [_value(*entry) for entry in self.fields]
        if len(out) == 40:
            out.append(_value(_UNKNOWN * 2))
        return out


@dataclass
class _Around:
    """里层命令从外层带进来的东西。"""
    assigned: dict = field(default_factory=dict)
    loaded: bool = False          # 有没有从外面读进来过变量（source、eval…）
    windows: bool = False         # 外层是 Windows 的 cmd（只有最外层可能是）
    host: bool = False            # 这台电脑是 Windows（套了几层都不变）
    box: "Segment | None" = None
    fed: bool = False
    fetched: int = 0
    peek: bool = False            # 只是先看一眼结果，不再往里看数组
    items: "Names | None" = None  # xargs sh -c '…'、find -exec sh -c '…'：喂进来的是哪批名字
    marks: tuple = ()             # 写在里层命令里、会被那批名字替掉的记号（{}、-I 后面的）
    params: list | _Positional | None = None    # sh -c '…' 名字 a b：里层的 $0 $1 $2；None＝不知道（最外层、函数里）
    old: bool = False             # 照 bash 3.2 的拆法找 $(…)、${…} 的收尾
    budget: list = field(default_factory=lambda: [_MAX_REPEAT, _MAX_SPLICE])   # 里外共用一份：上面两个「最多」还剩多少
    turns: int = 0                # 从 cmd、PowerShell 里又起 bash，转了几回
    steps: list | None = None     # 转过来时，cmd、PowerShell 那边还剩多少步：两边来回套也共用一份
    other: bool = False           # 最外层是 cmd、有说不准的地方时再走一遍，按另一种可能算：bash 是 WSL 的，那句 cd 没换成（见 parse）
    readonly: bool = False       # 仅供本次只读检查复用词法结果


# 只认开头的两词赋值，排除转义、重定向、路径和可嵌套外壳的参数。
_PLAIN_SET = re.compile(r"[ \t]*([sS][eE][tT])[ \t]+([A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_%.-]*)[ \t]*&(?![&>])")
_SCRIPT_WORD = re.compile(r'"([^"$\x60\\\n]*)(?:\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])([^"$\x60\\\n]*))?";')
_ASSIGN_VARIABLES = re.compile(r"[ \t]*([A-Za-z_][A-Za-z0-9_]*)=((?:\$[A-Za-z_][A-Za-z0-9_]*)+);")
_GROUP_BRACE = re.compile(r"[ \t]*([{}])(?=\s|[;&|]|\Z)")


class _Parser:
    def __init__(self, cmd, cwd, around, readonly=False, lines=None):
        self.s, self.cwd, self.oldcwd, self.dirs = cmd, cwd, None, []
        self.around, self.windows, self.budget = around, around.windows, around.budget
        self.assigned, self.loaded = dict(around.assigned), around.loaded      # 键 "export 名字"＝导出了没有（None＝不知道），"set -a"＝往后赋的都导出
        self._sudo_drop = self._sudo_mask = None  # 仅本次解析复用名字和清空模板，不缓存变量值
        self._export_head = None    # 只记上一次包装词的解析结果，不复用变量、目录或判定
        declarations = cmd
        has_reads = len(cmd) < 256 or any(map(cmd.__contains__, _READ_HINTS))
        has_loops = "for" in cmd or "select" in cmd
        if ((has_reads or has_loops) and type(cmd) is str and 1024 <= len(cmd) <= 131072 and "((" not in cmd
                and 32 <= cmd.count(";") <= 4096):
            # 只缩短收集变量名的查找文本。除 ((…)) 外，这两条规则都不会跨分号匹配。
            # 后续拆词、名单、作用域与计费仍逐段处理完整命令。
            parts = cmd.split(";")
            unique = dict.fromkeys(parts)
            if len(unique) * 2 < len(parts):
                declarations = ";".join(unique)
        read_args = set(_READ_NAMES.findall(declarations)) if has_reads else ()
        self.read_names = {n for args, expr in read_args for n in _NAME.findall(args or expr)}
        self.unset_unknown = self.read_names | set(_LOOP_NAMES.findall(declarations)) if has_loops else self.read_names
        self.later = None             # 命令里别处赋过值的名字，用到才找
        self.segments, self.nested, self.scopes, self.loops = [], [], [], []
        self.redirect, self.herestring, self.heredocs = "", "", []
        self._literal_list = None
        self._literal_source = None
        # 只有管道和预读命令替换的调用方会取这一段的输出名单。嵌套外壳各自处理。
        self.need_output = around.peek or "|" in cmd
        self.readonly = readonly
        self.lines = ({} if lines is None else lines) if (readonly and (";" in cmd or "|" in cmd or "\n" in cmd or not self.windows and "&" in cmd) and not around.peek and not around.box and not around.fed
                            and not around.fetched and not around.marks) else None
        self.bodies = {} if readonly else None
        self.line_at = {} if self.lines is not None else None
        self.prefixes = {} if self.lines is not None else None
        self.script_at = None
        self.names = {} if readonly and len(cmd) >= 256 else None
        self.pos = self.seg_start = 0
        self.piped, self.source, self.refeed = False, None, None
        self.repeats = 0              # 套在几层「不止走一遍」的地方：while 循环、函数体
        self.function = False         # 刚看到 名字()，后面的 { 是函数体（只在套得太深、不单独走时用）
        self.functions, self.defined, self.trapped, self.traps, self.ran_traps, self.depth = {}, [], set(), [], set(), 0
        self.params = around.params
        self.fetched, self.group = 0, (around.fed, around.fetched)
        self.cmd = _Cmd(cwd, _windows_env(), True, [], [_MAX_STEPS]) if self.windows else None      # 最外层是 cmd 时，set 过的变量记在这里
        self.unsure = False           # 有没有说不准换没换成的 cd
        self.new_segment()
        self.seg_start = 0
        self.reset_word()

    def new_segment(self):
        self.seg, self.redirect, self.herestring = Segment(cwd=self.cwd, piped=self.piped), "", ""
        self.before, self.seg_start = dict(self.assigned), self.pos + 1
        self.marks = (len(self.segments), len(self.nested))

    def inherit(self, **changes):
        if "assigned" not in changes:  # 已指定导出变量时无需准备另一份马上被覆盖的字典
            names = dict.fromkeys(self.unset_unknown | (self.named_later() if self.repeats else set()))
            changes["assigned"] = {**names, **self.assigned}
        return _Around(**{"loaded": self.loaded, "box": self.around.box, "budget": self.budget, "params": self.params,
                          "old": self.around.old, "host": self.around.host, "turns": self.around.turns, "steps": self.around.steps, **changes})

    def exported(self, before=(), shell=""):
        """另起的外壳拿得到的变量：导出过的，和引擎环境里本来就有的（重新赋值后传过去的是新值）。
        回一组 {assigned, loaded}，逐份都要判。before＝外壳名前面的词：里面有 sudo 时有两份，除了它留下的都清掉算一份，照样传进去算一份。shell＝外壳名照原样写的。"""
        if (len(before) > 32 and (not self.cmd or not self.cmd.env.own) and self.names is not None
                and all(command_name(t) not in _EXPORT_PROGRAMS for t in dict.fromkeys(w.text for w in before))):
            before = ()
        if len(before) <= 1:
            prefix = ((before[0].text, before[0].opaque),) if before else ()
        else:
            prefix = tuple((w.text, w.opaque) for w in before)
        if self._export_head is None or prefix != self._export_head[0]:
            kept = _kept_by_sudo(before)
            self._export_head = prefix, _loads_more(before), kept, _loads_more(before, True) if kept is not None else False
        _, more, kept, after = self._export_head
        out = {}
        for name, value in self.assigned.items():
            key = "export " + name
            passed = self.assigned[key] if key in self.assigned else _environment_has(name)
            # unset、export -n 过的：里层拿到的是空，不是不知道。中间又隔着 env $(cat .env)、dotenv 的，可能重新给了值，还是不知道
            if passed is None:
                out[name], out[key] = _value(_NOT_SURE), None
            elif passed or (not more and key in self.assigned):
                out[name], out[key] = value if passed else "", passed
        missing = self._not_in_wsl(before, shell)
        if missing:
            out = _without(out, missing)
        ways = [{"assigned": out, "loaded": self.loaded or more}]
        if kept is not None:
            if self._sudo_drop is None:
                self._sudo_drop = {n for n in os.environ if n not in _SHELL_OWN and not _SUDO_KEEPS.fullmatch(n)}
            left = self._sudo_left(out, kept)
            cleared = {"assigned": left, "loaded": after}
            ways = [cleared] + ways * (cleared != ways[0])
        return ways

    def _sudo_left(self, out, kept):
        """变量名、顺序和保留名单一样时，复用清空模板。每段仍有独立字典，保留的值取自当前段。"""
        names = tuple(out)
        if self._sudo_mask is None or self._sudo_mask[:2] != (names, kept):
            local = {n for n in names if _NAME.fullmatch(n) and n not in _SHELL_OWN and not _SUDO_KEEPS.fullmatch(n)}
            drop = (self._sudo_drop | local) - kept
            blank = _without(dict.fromkeys(names), drop, drop)
            live = tuple(n for n in names if blank[n] is None)
            self._sudo_mask = names, kept, blank, live, drop - self._sudo_drop
        _, _, blank, live, extra = self._sudo_mask
        left = blank.copy()
        for n in live:
            left[n] = out[n]
        for n in extra:  # 本段额外清掉的名字仍按此刻的引擎环境判断是空还是缺席
            if not _environment_has(n):
                del left[n]
        return left

    def _not_in_wsl(self, words, shell=""):
        """最外层的 cmd 里 set 过、这条命令却拿不到的名字：前面写明了 wsl，或者这一遍就当 bash 是 WSL 的（写全了 Git 那个 bash 的路径的不算）。"""
        if not self.windows or not self.cmd.env.own:
            return ()
        inside = self.around.other and not _GIT_SHELL.search(shell) or any(command_name(w.text) == "wsl" for w in words)
        return self.cmd.env.not_in_wsl() if inside else ()

    def put(self, name, value):
        self.assigned[name] = value
        if self.assigned.get("set -a"):
            self.assigned["export " + name] = True

    def closing(self, i, close, literal=False):
        """从 s[i] 起找配对的收尾；${…} 里没有 <<EOF 正文。"""
        return _balanced(self.s, i, close, not self.around.old and self.s[i - 2:i] != "${", literal and not self.around.old)

    def nest(self, text, cwd=False, **changes):
        """套在里面的一条命令，留着单独拆：按此刻的目录和变量算。"""
        self.nested.append((text, self.cwd if cwd is False else cwd, self.inherit(**changes)))

    def look(self, text):
        """先拆一眼里面那条命令，好算它的结果；真正的判定仍由 nest 那份来做。"""
        sub = _Parser(text, self.cwd, self.inherit(peek=True))
        try:
            sub.run()
        except Exception:  # noqa: BLE001 里面拆不动，不连累外面
            sub.segments, sub.source = [], None
        return sub

    def reset_word(self):
        self.buf, self.started, self.glob, self.listed, self.items = [], False, False, None, None
        self.start, self.equals, self.assign, self.unsplit = None, 0, False, ""

    # —— 收词、收段 ——
    def end_word(self):
        if not self.started:
            self.start = None
            return
        marked, glob, listed, items = "".join(self.buf), self.glob, self.listed, self.items
        if self.around.marks and any(_UNKNOWN + m + _UNKNOWN in _plain_braces(marked) for m in self.around.marks):
            listed = self.around.items
        whole = self.unsplit + marked if self.unsplit else ""
        raw = self.s[self.start:self.pos] if self.start is not None else ""
        self.reset_word()
        redirect, self.redirect = self.redirect, ""
        if redirect == "<<":
            self.heredocs.append((marked.replace(_UNKNOWN, ""), bool(re.search(r"['\"\\]", raw)), self.seg, len(self.segments)))
        elif redirect == "<<<":
            self.herestring = _handed_in(marked)       # 内容本身，不是文件名
        elif redirect != "&":            # 2>&1、<&3：后面是描述符，不是文件
            into = self.seg.words if not redirect else {">": self.seg.writes, "<": self.seg.reads}[redirect]
            if _OPEN in marked or _CLOSE in marked or _COMMA in marked:
                into.extend(make_word(one, glob, raw, listed, whole) for one in _expand_braces(marked))
            else:
                into.append(make_word(marked, glob, raw, listed, whole))
        if not redirect and _ASSIGN.match(marked) and self.seg.program in _DECLARES:
            name, value = marked.split("=", 1)
            if name.endswith("+"):
                name = name[:-1]
                prior = self.lookup(name)
                value = None if prior is None or items is not None else prior + value
            self.put(name, None if value is None else _value(value, glob, listed, items))

    def end_segment(self, alone=False):
        """收一段。alone＝它后面是 | 或 &：在另开的子外壳里跑，cd 和赋值都带不出来。
        返回非 None＝跳回那个位置再走一遍（for 的名单还有下一个）。"""
        self.end_word()
        seg, back = self.seg, None
        if seg.words or seg.writes or seg.reads:
            # seg.program 已确定程序头。收段时不再改词，后续检查可以使用同一个位置。
            program = seg.program
            at, wrappers = seg._head.at, seg._head.wrappers
            same_shell = wrappers <= _SAME_SHELL
            seg.shell_cwd = self.cwd
            if seg._head.dirs:
                for d in seg.dirs:
                    seg.cwd = _cd_target(d, seg.cwd)
            seg.source, seg.box = self.source if seg.piped else None, self.around.box
            fed, fetched = self.group
            seg.fed, seg.fetched = seg.piped or fed, max(self.fetched, fetched) if seg.piped else fetched
            called = self.functions.get(seg.words[at].text) if at >= 0 and same_shell and "command" not in wrappers else None
            seg.called = called is not None
            if at > 0 and program not in _DECLARES:     # X=值 命令、env X=值 命令：这条命令拿得到
                assignments = (w.text for w in seg.words[:at] if "=" in w.text)
                if at > 16:
                    assignments = dict.fromkeys(assignments)
                self.assigned.update(("export " + _NAME.match(t).group(), True) for t in assignments if _ASSIGN.match(t))
            seg.envs = self.exported(seg.words[:at], seg.words[at].text) if program in _SHELLS or program in _WIN_SHELLS else None
            self.segments.append(seg)
            self._nested_commands(seg, at, program)
            if program == "find":
                self._find_commands(seg)
            if alone or seg.piped or not same_shell or program not in _DECLARES:
                self.assigned = self.before  # X=值 命令：只对这一条命令有效
            if called:
                self._call(called, seg, not alone and not seg.piped)
            elif same_shell:
                self._read_names(seg, program)
                if not alone and not seg.piped:
                    self._loads(seg, program)
                    self._change_dir(seg)
            if self.need_output:
                self.source = _prints(seg)
            self.fetched = max(seg.fetched, _FETCHERS.get(program, 0), self.fetched if program in _CLOSERS else 0)
            back = self._loop(seg)
            self.piped = False
        self.new_segment()
        return back

    # —— 命令里自己定义的函数 ——
    def _define(self, i):
        """s[i:] 是函数体：先记下来，调用时才走。返回函数体后面的位置；不是函数体、套得太深回 None。"""
        body = _BODY.match(self.s, i)
        names = [w.text for w in self.seg.words if w.text not in _RESERVED and w.text != "function"]
        if not body or len(names) != 1 or self.depth >= _MAX_CALLS:
            return None
        end = _function_end(self.s, body.end()) if body.group(1) == "{" else None
        if end is None:
            end = self.closing(body.end(), "}" if body.group(1) == "{" else ")")
        text = self.s[body.end():end] if body.group(1) == "{" else self.s[body.start(1):end + 1]
        self.functions[names[0]] = one = _Function(names[0], text, self.cwd)
        self.defined.append(one)
        self.new_segment()
        self.reset_word()
        return end + 1

    def _run_body(self, text, cwd, refeed=None, words=(), **changes):
        """把函数体走一遍，里面的每一段并进来。"""
        sub = _Parser(text, cwd, self.inherit(**changes), self.readonly)
        sub.windows, sub.cmd, sub.functions, sub.depth, sub.refeed = self.windows, self.cmd, self.functions, self.depth + 1, refeed
        sub.oldcwd, sub.dirs = self.oldcwd, list(self.dirs)
        try:
            pos = 0
            if not sub.around.marks and sub.lines is None:
                for name, end in words:
                    sub.seg.words.append(Word(name, raw=name, marked=name))
                    sub.pos = sub.start = end
                    pos = sub._operator(";", end)
                    if pos != end + 1:       # 循环要求回跳时，交还原分析器
                        break
            sub.run(pos)
        except Exception:  # noqa: BLE001 函数体拆不动，不连累外面
            sub.cwd = None
        self.segments += sub.segments
        self.nested += sub.nested
        if sub.traps:
            times = Counter(_SET_NAMES.findall(text))
            once = {name: value for name, value in sub.assigned.items() if times[name] == 1}      # 赋过几次的，说不准 trap 跑的时候是哪个值
            self.traps += [[trap, self.subshells(), left, {**once, **inside}] for trap, _level, left, inside in sub.traps]
        return sub

    def _take_call(self, one, depth):
        """每次调用（包括递归和只读分析）都要判深度、扣掉本次函数体的长度。"""
        if depth >= _MAX_CALLS or self.budget[0] <= 0:
            self.cwd, self.loaded = None, True
            return False
        self.budget[0] -= max(_MIN_REPEAT, len(one.text))
        one.done = True
        return True

    def _literal_body(self, one, seg, depth):
        """整组函数都只有普通词和分号。每次按实时函数表和目录取词，调用边和顺序不变。"""
        for name, program, count in one.literals:
            nested = self.functions.get(name)
            while count:
                key = name, self.cwd, nested is not None, seg.fed, seg.fetched
                part = self.bodies.get(key)
                if part is None:
                    head = _Head()
                    head.at, head.text, head.program = 0, name, program
                    part = Segment([Word(name, raw=name, marked=name)], cwd=self.cwd, shell_cwd=self.cwd,
                                   called=nested is not None, fed=seg.fed, fetched=seg.fetched, _head=head)
                    if len(self.bodies) < 64:
                        self.bodies[key] = part
                if nested is None:
                    if count == 1:
                        self.segments.append(part)
                    else:
                        self.segments.extend([part] * count)
                    break
                self.segments.append(part)
                count -= 1
                if self._take_call(nested, depth):
                    self._literal_body(nested, part, depth + 1)
                elif part.cwd is None:
                    # 超出深度或预算时目录变成未知。已用未知目录记过一段后，余下同名调用的状态不再变化。
                    self.segments.extend([part] * count)
                    break

    def _call(self, one, seg, lasting):
        """调用函数：按此刻的目录、变量和给的参数走一遍，里面的 cd 和赋值留下来。"""
        if not self._take_call(one, self.depth):
            return
        if (self.readonly and one.literals and self.around.box is None and len(self.functions) <= 64
                and (len(self.functions) == 1 and self.functions.get(one.name) is one
                     or all(f.literals for f in self.functions.values()))):
            cwd, loaded = self.cwd, self.loaded
            if lasting:
                # 没有待补全的变量名时，只需复制当前变量表。循环中的后续赋值仍交给 inherit。
                self.assigned = self.inherit().assigned if self.repeats or self.unset_unknown else self.assigned.copy()
            self._literal_body(one, seg, self.depth + 1)
            if not lasting:
                self.cwd, self.loaded = cwd, loaded
            return
        params = [_value(w.marked or w.text, w.glob, w.listed) for w in seg.words[seg.at:][:40]]
        sub = self._run_body(one.text, self.cwd, seg.source, words=one.words, params=params, fed=seg.fed, fetched=seg.fetched)
        if lasting:
            self.cwd, self.oldcwd, self.dirs, self.assigned, self.loaded = sub.cwd, sub.oldcwd, sub.dirs, sub.assigned, sub.loaded

    def subshells(self):
        """此刻套在几层 ( ) 里。"""
        return sum(kind == "(" for kind, _saved, _group, _function in self.scopes)

    def _run_traps(self):
        """trap '命令' EXIT：外壳退出（或那层括号结束）时才跑，目录和变量按那时候的算。函数里写的，由调用它的那一层来跑；
        inside＝函数里赋的值：函数在管道里、后台跑时带不出来，外面没有同名的才用它。"""
        if self.depth or self.around.peek or not self.traps:
            return
        names = dict.fromkeys(self.unset_unknown | self.named_later())
        self.repeats += 1
        while self.traps:                                    # 跑的时候可能又设了新的，接着往下走
            text, _level, left, inside = self.traps.pop(0)
            cwd, assigned, loaded = left or (self.cwd, self.assigned, self.loaded)
            if (text, cwd) not in self.ran_traps:
                self.ran_traps.add((text, cwd))
                self._run_body(text, cwd, assigned={**names, **inside, **assigned}, loaded=loaded)
        self.repeats -= 1

    def _uncalled(self):
        """定义了、没见着谁调用的函数（交给 trap 的、别处按名字叫的）：变量按最后的值，参数当不知道，也走一遍。"""
        self.repeats += 1
        for one in self.defined:
            if not one.done:
                self._run_body(one.text, self.cwd if one.name in self.trapped else one.cwd, params=None)
        self.repeats -= 1

    def _read_names(self, seg, program):
        """值从外面读进来的变量：算不出来。前面管道喂的是一批认得的名字时，记下是哪一批。"""
        if program in _READS_NAMES or program == "let":
            names = _read_targets(seg)
        elif program == "printf" and (args := seg.args) and args[0].text == "-v":
            names = [w.text for w in args[1:2]]
        else:
            return
        self._read_into(seg, program, names)

    def _read_into(self, seg, program, names):
        fed = seg.source or (seg.reads and next((w.listed for w in seg.reads if w.listed), None)) or self.refeed
        for name in names or (["REPLY"] if program == "read" else []):
            one = fed and program != "getopts" and len(names) < 2
            self.put(name, _value(_UNKNOWN + "$" + name + _UNKNOWN, listed=fed) if one else None)

    def _loads(self, seg, program):
        """source、eval、export $(…)：带进来哪些变量不知道，从这往后没赋过值的都不能当成空的。export X、set -a：导出了哪些也记下。"""
        args = seg.args
        if program and program in _DECLARES:
            text = " ".join(w.text for w in args)
            flag = re.match(r"(?:[-+]\S* )*?([-+])[A-Za-z]*%s" % ("n" if program == "export" else "x"), text)
            if program == "export" or flag:
                on = not flag if program == "export" else flag.group(1) == "-"
                self.assigned.update(("export " + m.group(), on) for m in (_NAME.match(w.text) for w in args) if m)
        if program in ("source", ".") and args:
            self._read_in()
        elif program == "eval" and any(w.opaque or _EVAL_SETS.search(w.text) for w in args):
            self._read_in()
        elif program and program in _DECLARES and any(w.opaque and not _ASSIGN.match(w.text) for w in args):
            self._read_in()
        elif program == "trap":
            named = operands(args)
            self.trapped.update(n for w in named[:1] for n in _NAME.findall(w.text))
            if len(named) > 1 and named[0].text.strip(" -"):      # trap - EXIT 是取消，trap '' INT 是不理会
                self.traps.append([named[0].handed, self.subshells(), None, {}])
        elif program == "set" and self.windows and args and args[0].text[:1] not in ("-", "+"):      # cmd 的 set 名字=值：从这往后另起的外壳都拿得到
            raw = " ".join(w.raw for w in args)
            filled = self.percent(raw)
            name = self.cmd.assign(raw if filled is None else filled)
            if _NAME.fullmatch(name):
                self.put(name, None if filled is None else _value(self.cmd.env.look(name)))
                self.assigned["export " + name] = True
        elif program in ("set", "shift"):
            self.params = None               # set -- a b：$1 $2 换了
            text = " ".join(w.text for w in args)
            for sign in re.findall(r"(?:^| )([-+])[A-Za-z]*(?:a|o allexport)", text.split("--")[0]) if program == "set" else ():
                self.assigned["set -a"] = sign == "-"
        elif program == "unset":
            for name in (w.text for w in operands(args) if _NAME.fullmatch(w.text)):
                self.assigned[name], self.assigned["export " + name] = "", False

    def _read_in(self):
        """从外面读进来了一批变量。先前 unset 过的可能又有了值：从「空」改成「不知道」；导出没导出也不知道了（"export 名字" 记成 None）。"""
        self.loaded = True
        for key in [key for key, on in self.assigned.items() if on is False and key.startswith("export ")]:
            self.assigned[key] = None
            name = key[len("export "):]
            if self.assigned.get(name) == "":
                self.assigned[name] = _value(_NOT_SURE)

    def _loop(self, seg, layout=None):
        """for / while / done。for 的名单逐个代进去：走到 done 就换下一个值，跳回循环体开头。"""
        words = seg.words
        k, repeats, lead = layout or _loop_start(words)
        for _ in range(repeats):
            self._enter("", [], True)
        if lead in ("for", "select") and k + 1 < len(words):
            count = len(words) - k - 3
            if (lead == "select" or count <= 0 or words[k + 2].text != "in"
                    or (count > 1 and (len(self.loops) > 3 or self.budget[0] <= 0))):
                values = [None]
            else:
                values = [_value(w.marked or w.text, w.glob, w.listed) for w in words[k + 3:]]
            self._enter(words[k + 1].text, values[:0:-1], values[0] is None)
            self.put(words[k + 1].text, values[0])
        elif lead == "done" and self.loops:
            return self._next_round(seg)
        return None

    def _enter(self, name, values, again):
        state = None if name else (self.seg.shell_cwd, self.oldcwd, list(self.dirs), dict(self.before), self.loaded)
        self.loops.append(_Loop(name, values, self.pos + 1 if name else self.seg_start, again, self.marks, self.refeed is not None, state))
        self.repeats += again
        self.refeed = None

    def _next_round(self, seg):
        loop = self.loops[-1]
        if loop.values:
            self.budget[0] -= max(_MIN_REPEAT, self.pos - loop.start)
            if self.budget[0] <= 0:                  # 名单太长：剩下的合在一起，当算不出来的再走一遍
                loop.values = [None]
            self.assigned[loop.name] = loop.values.pop()
            return loop.start
        self.loops.pop()
        self.repeats -= loop.again
        if loop.name or loop.refed or self.budget[0] <= 0 or not seg.reads:
            return None
        listed = seg.reads[0].listed if len(seg.reads) == 1 else next((w.listed for w in seg.reads if w.listed), None)
        if listed:      # while read d; do …; done < <(find …)：读的是什么写在后面，知道了再走一遍
            self.budget[0] -= max(_MIN_REPEAT, self.pos - loop.start)
            del self.segments[loop.marks[0]:], self.nested[loop.marks[1]:]
            self.cwd, self.oldcwd, dirs, assigned, self.loaded = loop.state
            self.dirs, self.assigned = list(dirs), assigned.copy()
            self.refeed = listed
            if self.readonly and self.prefixes and self.budget[0] > 0 and self.loops:
                self._refeed_steps(loop)
            return loop.start
        return None

    def _refeed_steps(self, inner):
        """嵌套的 while read 同名变量，循环体只有普通词加末尾的 $名字，输入也是同一条字面量。
        上一层回灌会丢掉内层刚生成的所有段。这些临时轮只需逐轮核算展开与重复开销。
        只在能推演到预算用完时使用。保留的最后一轮仍正常逐段生成，每层各有自己的名单。
        """
        s, start, literal = self.s, inner.start, self._literal_list
        if (not literal or type(self.budget) is not list or len(self.budget) != 2 or self.budget[0] > _MAX_REPEAT
                or self.need_output or self.functions or self.fetched or self.piped or self.refeed != literal.names()
                or self.cmd and self.cmd.env.own):
            return
        opening = _READ_LOOP.match(s, start)
        prefix = opening and self.prefixes.get(opening.end())
        if not prefix or not prefix[2] or prefix[2].program in _FETCHERS:
            return
        name, at = opening[1], prefix[1]
        param = "$" + name
        if not s.startswith(param + ";", at):
            return
        closing = _LINE.match(s, at + len(param) + 1)
        if not closing or closing.end() != self.pos + 1 or closing.groups() != ("done", literal.text, ";"):
            return
        left, right = opening[0], closing[0]
        refed = [True]  # 从最里层向外，每层是否已经回灌过
        for depth, frame in enumerate(reversed(self.loops), 1):
            if (frame.refed or frame.name or not frame.again or frame.start != start - depth * len(left)
                    or not s.startswith(left, frame.start) or not s.startswith(right, closing.start() + depth * len(right))
                    or frame.marks != (len(self.segments) - depth, len(self.nested))):
                break
            refed.append(False)
            if len(refed) >= _REFEED_DEPTH:
                break
        repeat, splice = self.budget
        while repeat > 0:
            if False not in refed:
                return
            depth = refed.index(False)
            # 初读时变量未知；回灌时已经带名单。每一个 done 都会展开一次 <()。
            splice -= (len(param) + 2 if refed[0] else 0) + (depth + 1) * (len("<()") + 2)
            repeat -= max(_MIN_REPEAT, self.pos - start + depth * (len(left) + len(right)))
            refed[:depth + 1] = [False] * depth + [True]
        self.budget[:] = repeat, splice
        if not refed[0]:
            self.refeed = None

    def _cmd_cd(self, words):
        """最外层是 cmd 时的 cd、pushd：%名字% 先换成值，cd/d、cd\\、cd.. 可以不空格，反斜杠就是反斜杠。换到哪由 _Cmd.change 算，和里层是同一处。
        说不准换没换成的（cd"目录"；不带 /d 又换了盘），这一遍当换成了，另一遍当没换（见 parse）。回 (新目录,)；不是 cmd 的写法回 None。"""
        m = _CMD_CD.match(" ".join(w.raw for w in words))
        rest = self.percent(m.group(2)) if m else ""
        if rest is None:
            return (None,)
        if not m or _NOT_CMD_DIR.match(_CMD_CD_DRIVE.sub("", rest, count=1)):
            return None
        self.cmd.cwd, self.cmd.stack = self.cwd or _UNKNOWN * 2, self.dirs
        self.cmd.change(m.group(1).lower(), rest, rest[:1] not in tuple('",;='))
        self.unsure = self.unsure or self.cmd.meant is not None
        return (self.cmd.cwd if self.around.other else self.cmd.meant or self.cmd.cwd,)

    def _moved(self, new):
        self.cwd, self.oldcwd = new, self.cwd
        self.assigned.pop("PWD", None)
        self.assigned.pop("OLDPWD", None)

    def _change_dir(self, seg):
        words = seg.words
        found = self._cmd_cd(words) if self.windows else None
        if found:
            self._moved(found[0])
            return
        i = seg.at
        name = words[i].text if i >= 0 else ""   # cd 是外壳自带的：/usr/bin/cd 这种另起的程序换不了目录
        if name == "eval" and re.search(r"\b(?:cd|chdir|pushd|popd)\b", " ".join(w.text for w in words)):
            self.cwd = None                      # eval 里换了目录：换到哪不去猜
        if name not in _CD:
            return
        args, here = operands(words[i + 1:]), self.cwd
        if len(args) > 1 and args[0].text.lower() == "/d":   # Windows：cd /d D:\项目
            args = args[1:]
        if args and args[-1].whole:                          # cd $HOME，主目录的路径里带空格
            args = [make_word(args[-1].whole, args[-1].glob)]
        if name == "popd" or (name == "pushd" and not args):
            if name == "popd" and not args and not self.dirs:
                return                                       # 栈是空的：外壳报错，目录不变
            new = None if args else self.dirs.pop() if self.dirs else _home()      # 光一个 pushd：bash 报错，zsh 回主目录，往重里算
            if name == "pushd":
                self.dirs.append(here)
        elif not args:
            new = _home()
        elif len(args) > 1 or (name == "pushd" and args[0].text[:1] in ("+", "-")):
            new = None
        elif not args[0].text and not args[0].opaque:
            return
        else:
            new = self.oldcwd if args[0].text == "-" else _cd_target(args[0], here)
            if name == "pushd":
                self.dirs.append(here)
        self._moved(new)

    def _inner_text(self, word):
        """sh -c 后面那个词交给里层的内容。Windows 的 cmd 不碰双引号里的 $：原样交过去，由里层的外壳展开。"""
        raw = word.raw
        if self.windows and len(raw) > 1 and raw[0] == raw[-1] == '"':
            inside = raw[1:-1]
            if '"' not in inside:
                return inside
            if not re.search(r'(?<!\\)"', inside):
                return inside.replace('\\"', '"')
        return word.handed

    def percent(self, text):
        """最外层是 cmd 时，把 %名字% 换成值。换出来太长的（set X=%X%%X% 反复翻倍）不换，回 None。"""
        try:
            self.cmd.cwd = self.cwd                          # %CD% 跟着 cd 走
            return self.cmd.expand(text).replace(_SPACE, " ")
        except OverflowError:
            return None

    def _nested_commands(self, seg, at, program):
        """sh -c "…"、eval …、env -S "…"、watch "…"、bash <<< "…" 里套着的命令也拆开。"""
        # 独立一个程序名既没有参数也没有外层包装。eval 和重定向仍按原流程检查。
        if len(seg.words) == 1 and at == 0 and not self.herestring and program != "eval":
            return
        nested = None
        if (self.readonly and len(seg.words) >= 128 and not self.herestring and program not in _NESTED
                and not seg.wrappers & {"watch", "parallel"}):
            nested = {text for text in {w.text for w in seg.words} if command_name(text) in _NESTED}
            if not nested:
                return
        elif (self.names is not None and self.readonly and not self.herestring and program not in _NESTED
              and not seg.wrappers & {"watch", "parallel"}):
            # 长命令常重复出现短段。检查每个词的实际程序名，确实没有内层外壳时才省去参数展开的准备。
            for index, item in enumerate(seg.words):
                if index == at:
                    continue
                plain = self.names.get(item.text)
                if plain is None:
                    plain = command_name(item.text)
                    if len(self.names) < 128:
                        self.names[item.text] = plain
                if plain in _NESTED:
                    break
            else:
                return
        words, box = seg.words, box_start(seg)
        seen, scanned, split = 0, False, False
        feeds, marks = bool(seg.wrappers & _FEEDS), replace_marks(seg)
        items = seg.source if feeds else None

        def nested_items():
            """只有把名单交给内层命令时才再算一次 find 输出。普通段的管道输出照常独立计算。"""
            nonlocal items
            if items is None and marks and not feeds:
                items = _prints(seg)
            return items

        previous, fields = 0, ()

        def params(k):
            """sh -c '…' 后面跟着的词，就是里层的 $0 $1 …；xargs 喂进来的接在最后。"""
            nonlocal previous, fields
            if not marks and not feeds and k < len(words):
                # 同一段收词已结束。相邻位置参数有重叠时，只取后续新词的字段，保留各自独立的变量值。
                shared = fields[k - previous:] if k >= previous else ()
                previous = k
                fields = shared + tuple((w.marked or w.text, w.glob, w.listed) for w in words[k + len(shared):k + 40])
                return _Positional(fields)
            out = []
            for w in words[k:k + 40]:            # 再多的合成一个，当不知道
                if marks and not feeds and w.text in (";", "+"):
                    break
                mark = next((m for m in marks if m in w.text), None)
                w = unknown_word(mark, nested_items(), *w.text.split(mark, 1)) if mark else w
                out.append(_value(w.marked or w.text, w.glob, w.listed))
            if len(out) == 40:
                out.append(_value(_UNKNOWN * 2))
            return out + [_value(_UNKNOWN * 2, listed=items)] * 10 if feeds else out

        def inner(text, i, given_params=None, same=False):
            """same＝还在这个外壳里跑（eval），或者变量已经由外层换好了；否则是另起的，只拿得到导出过的变量。"""
            fed = seg.fed and not feeds
            for m in marks:
                text = text.replace(m, _UNKNOWN + m + _UNKNOWN)
            boxed = 0 <= box < i
            ways = [{"loaded": self.loaded or _loads_more(words[:i])}] if same else self.exported(words[:i], words[i].text) if seg.envs is None else seg.envs
            for way in ways:
                self.nest(text, _box_cwd(seg, box, i) if boxed else seg.cwd, box=seg if boxed else seg.box, fed=fed, fetched=seg.fetched if fed else 0,
                          items=nested_items(), marks=marks, params=given_params, **way)

        literal = None

        def code(word, i, start):
            nonlocal literal
            if (self.readonly and len(words) >= 32 and not marks and not feeds and not seg.fed
                    and seg.box is None and box < 0 and seg.envs and len(seg.envs) == 1):
                if literal is not None and word is literal[0]:
                    self.nested.append(literal[1])
                    return
                if word.raw == word.marked == word.text and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", word.text):
                    child, _, _, loop = _literal_line(word.text, seg.cwd, False)
                    if loop and _literal_fields([child]) and child.program not in _LINE_EFFECTS:
                        literal = word, child
                        self.nested.append(child)
                        return
            given_params = params(start)
            doc = _CAT_DOC.fullmatch(word.raw)       # bash -c "$(cat <<'EOF' … EOF)"：跑的就是那段正文
            text = doc.group(3) if doc else self._inner_text(word)
            for one in dict.fromkeys((text, self.percent(text) or text)) if self.windows else (text,):        # cmd 会先把 %名字% 换好再交给里层；没换的也看，里层又起 cmd 时用得上
                inner(one, i, given_params, bool(doc and not doc.group(1)))
        # 很长的参数表常有重复词。只在本段内保留程序名的折叠结果，命令和环境不会留给下次。
        names = {} if len(words) > 16 else self.names
        for i, word in enumerate(words):
            if nested is not None and word.text not in nested:
                continue
            if i == at:
                name = program
            elif names is None:
                name = command_name(word.text)
            elif (name := names.get(word.text)) is None:
                name = command_name(word.text)
                if names is not self.names or len(names) < 128:
                    names[word.text] = name
            if name == "eval" and i == max(0, at):
                inner(" ".join(w.handed for w in words[i + 1:]), i, self.params, True)
            elif name == "env" and (at < 0 or i < at) and not split:
                split = True
                for j in range(i + 1, len(words)):
                    m = re.match(r"(?:-[A-Za-z]*S|--split-string(?:=|$))(.*)", words[j].handed, re.S)
                    if m:
                        inner(" ".join([m.group(1)] + [w.handed for w in words[j + 1:]]), i)
                        break
            elif i >= seen and name in _DASH_C and not scanned:
                j = next((j for j in range(i + 1, len(words)) if re.match(r"(?:-[A-Za-z]*c|--command)$|--command=", words[j].text)), 0)
                scanned = not j
                if j:
                    glued = words[j].text.partition("=")[2]
                    seen = j + (not glued)
                    if glued:
                        inner(glued, i, params(seen + 1))
                    elif seen < len(words):
                        code(words[seen], i, seen + 1)
            elif i >= seen and name in _SHELLS and name not in _DASH_C:
                has_code, _stdin, seen = shell_command(words, i)
                if has_code and seen < len(words):
                    code(words[seen], i, seen + 1)
            elif i > at >= 0 and name in _WIN_SHELLS and words[at].opaque and "env" in seg.wrappers:       # env $(cat .env) pwsh -c …
                self.segments.append(Segment(words[i:], cwd=seg.cwd, shell_cwd=seg.shell_cwd, inside=True, box=seg.box, envs=self.exported(words[:i])))
        if at >= 0 and seg.wrappers & {"watch", "parallel"}:  # 这两个把后面的词拼成一条命令再交给外壳
            whole = " ".join(w.handed for w in words[at:])
            if whole != words[at].text or re.search(r"\s", whole):
                inner(whole, at)
        if self.herestring and seg.program in _SHELLS:
            inner(self.herestring, at)

    def _find_commands(self, seg):
        """find … -exec 命令 … \\; 里的命令另成一段，和单独写出来一样判。"""
        words, at = seg.words, seg.at
        prior = None
        k = at + 1
        while k < len(words):
            if words[k].text in _FIND_RUNS:
                end = k + 1
                while end < len(words) and words[end].text != ";" and not (words[end].text == "+" and words[end - 1].text == "{}"):
                    end += 1
                body = words[k + 1:end]
                cwd = None if words[k].text.endswith("dir") else seg.cwd
                if body and prior is not None and cwd == prior.cwd and body == prior.words:
                    self.segments.append(prior)
                elif body:
                    inner = Segment(body, cwd=cwd, shell_cwd=seg.shell_cwd, inside=True, box=seg.box)
                    inner.envs = self.exported(words[:k + 1 + inner.at]) if inner.program in _WIN_SHELLS else None
                    self.segments.append(inner)
                    if self.readonly and seg.box is None and inner.envs is None and not any(w.listed for w in body):
                        prior = inner
                k = end
            k += 1

    # —— 变量 ——
    def named_later(self):
        if self.later is None:
            self.later = set(_SET_NAMES.findall(self.s)) if "=" in self.s else set()
        return self.later

    def lookup(self, name):
        """变量此刻的值；算不出来 → None。没赋过值的是空串：rm -rf "$没设过的变量/" 其实就是 rm -rf /。"""
        if self.windows and name in self.cmd.env.own and name in self._not_in_wsl(self.seg.words[:20]):      # wsl rm -rf $X：$X 由 WSL 里的外壳展开，cmd 自己不认 $
            return ""
        if name in self.assigned:        # 循环里 read 来的，第二圈起就不是先前那个值了
            now = self.assigned[name]
            return None if self.repeats and name in self.read_names and not getattr(now, "listed", None) else now
        if name in self.unset_unknown:
            return None
        if name == "HOME":
            return _home()
        if name in ("PWD", "OLDPWD"):    # 命令自己的当前目录，不是引擎进程的
            here = self.cwd if name == "PWD" else self.oldcwd
            return None if partly(here) else here
        if self.loaded or (self.repeats and (name in self.named_later() or _SOURCES.search(self.s))):
            return None                  # source 带进来的，或函数、循环里后面才赋值的
        return os.environ[name] if name in os.environ else None if name in _SHELL_OWN else ""

    def default(self, text):
        """${X:-缺省} 里的缺省值；写得复杂的算不准，回 None。"""
        text = text[1:-1] if len(text) > 1 and text[0] == text[-1] and text[0] in "'\"" else text
        if not _DEFAULT.fullmatch(text):
            return None
        out = []
        for m in re.finditer(r"\$\{?(\w+)\}?|[^$]+", text):
            out.append(self.lookup(m.group(1)) if m.group(1) else m.group(0))
        return None if None in out else "".join(out)

    def expand(self, body):
        """${…} 里面的内容 → 值；算不出来 → None。认 ${X}、${X:-缺省}、${X:=缺省}、${X:+有值时}、${X:?提示}、${X%写死的后缀}、${X#写死的前缀}。"""
        m = _NAME.match(body)
        if not m:
            return None
        name, rest = m.group(0), body[m.end():]
        value = self.lookup(name)
        if not rest or value is None or rest in ("[@]", "[*]"):
            return value
        op = re.fullmatch(r":?([-=?+])(.*)", rest, re.S)
        if op:
            kind = op.group(1)
            if kind == "+":
                return value and (None if _UNKNOWN in value else self.default(op.group(2)))
            if value or kind == "?":
                return value or None
            default = self.default(op.group(2))
            if kind == "=":                      # 缺省值真的赋给它，后面都看得见
                self.assigned[name] = self.before[name] = default
            return default
        cut = re.fullmatch(r"(%%?|##?)([\w./-]+)", rest)
        if not cut or (value.endswith(_UNKNOWN) if rest[0] == "%" else value.startswith(_UNKNOWN)):
            return None
        kept = value.removesuffix(cut.group(2)) if rest[0] == "%" else value.removeprefix(cut.group(2))
        return _value(kept, getattr(value, "glob", False))

    def place(self, value, mark="", quoted=True):
        """把变量或命令替换的结果接进当前的词；None＝算不出来，放个记号。
        没加引号的照外壳的规矩：空的整个消失，带空白的拆成几个词。赋值、重定向的目标、[[ ]] 和 case 里不拆；cmd 不认 $，也不拆。"""
        self._place_value(_spliced(value, mark, self.budget), quoted)

    def _place_value(self, value, quoted):
        glob, listed = getattr(value, "glob", False), getattr(value, "listed", None)
        whole = quoted or self.windows or (value and not _BLANKS.search(value)) or self.redirect or self.assign
        pieces = [value] if whole or self.seg.program in ("[[", "case") else _BLANKS.split(value)
        unsplit = self.unsplit + "".join(self.buf) + value if len(pieces) > 1 else ""
        # 简单字面量拆词时只在首尾和外侧拼接。中间词逐一生成，保留名单和通配标记。
        middle = ()
        if self.readonly and len(pieces) >= 4 and not self.around.marks and _SIMPLE_FIELDS.fullmatch(value):
            middle = pieces[1:-1]
            pieces = [pieces[0], pieces[-1]]
        for k, piece in enumerate(pieces):
            if k:
                self.end_word()
                if middle:
                    if listed is None and len(middle) >= 16:
                        fields = {t: Word(t, False, glob, "", t) for t in dict.fromkeys(middle)}
                        self.seg.words.extend(map(fields.get, middle))
                    else:
                        self.seg.words.extend(Word(text, False, glob, "", text, listed) for text in middle)
            if piece or len(pieces) == 1 and (value or whole):
                self.started, self.listed = True, self.listed or listed
                self.glob = self.glob or glob or (not quoted and ("*" in piece or "?" in piece or "[" in piece))
                self.buf.append(piece)
        if unsplit and self.started:
            self.unsplit = unsplit[:-len(pieces[-1])]

    def place_items(self, items, quoted):
        """"${数组[@]}"：一项一个词，首尾和旁边的字拼在一起。"""
        if self.assign or self.redirect:
            self.place(None, "${}")
            return
        # 带引号的普通数组。首尾仍与相邻文字拼接，中间每项单独扣除展开预算。
        if (self.readonly and quoted and not self.around.marks and len(items) >= 16
                and all(type(t) is _Value and not t.glob and t.listed is None and len(t) <= 20
                        and _SIMPLE_FIELDS.fullmatch(t) for t in items[1:-1])):
            self.place(items[0])
            self.end_word()
            seen = {}
            for item in items[1:-1]:
                text = _spliced(item, "", self.budget)
                if text not in seen:
                    seen[text] = make_word(str(text))
                self.seg.words.append(seen[text])
            self.place(items[-1])
            return
        for k, item in enumerate(items):
            if k:
                self.end_word()
            self.place(item, quoted=quoted)

    def substitute(self, inner, mark, quoted=True):
        """$(…) / `…`：里面的命令单独拆，结果算得出来的接上，算不出来的放个记号。"""
        if not inner:
            self.place(None, mark, quoted)
            return
        ready = self._known_output(inner, mark)
        if ready is None:
            self.nest(inner)
            ready = self.output(inner, mark)
        self.place(ready, mark, quoted)

    def _known_output(self, inner, mark):
        """本次只读解析中已认出的字面量名单。仍按原顺序逐次入队，名单的判定字段不共享。"""
        literal = self._literal_list
        if (not self.readonly or not literal or literal.text != inner or literal.cwd != self.cwd
                or type(literal.cwd) is not type(self.cwd) or self.around.box is not None):
            return None
        return _value(_UNKNOWN + mark + _UNKNOWN, listed=self._listed(literal))

    def _repeat_output(self, i):
        """一行中连续的独立替换词。只复用已经识别的原文，每个名字来源和展开开销都独立保留。"""
        literal = self._literal_list
        if (self.around.box is not None or self.around.marks or type(literal.cwd) is not type(self.cwd)
                or self.cwd != literal.cwd or self.start is not None or self.started or self.redirect):
            return i
        mark = self.s[i] + "()"
        raw = mark[:2] + literal.text + ")"
        while self.s.startswith(raw, i):
            end = i + len(raw)
            if end < len(self.s) and self.s[end] not in " \t":
                break
            names = self._listed(literal)
            marked = _spliced(_UNKNOWN + mark + _UNKNOWN, mark, self.budget)
            self.seg.words.append(Word(mark, True, False, raw, marked, names))
            i = end + (end < len(self.s))
        return i

    def _listed(self, literal):
        cached = self._literal_source
        if not cached or cached[0] is not literal:
            cached = self._literal_source = literal, literal.segment(), literal.names().words
        self.nested.append(cached[1])
        return Names(cached[2], literal.narrowed, literal.cwd, literal.files)


    def output(self, inner, mark):
        """命令替换的结果：认 pwd、mktemp 和列名字的（find、ls、git ls-files、echo）；别的 → None。"""
        if len(inner) > 400 or re.search(r"[$<>]\(|`", inner):
            return None
        previous = self._literal_list
        if previous and previous.text == inner and previous.cwd == self.cwd:
            return _value(_UNKNOWN + mark + _UNKNOWN, listed=previous.names())
        sub = self.look(inner)
        segs = [s for s in sub.segments if not s.inside]
        if not segs or not all(s.wrappers <= _SAME_SHELL for s in segs):
            return None
        last = segs[-1]
        if last.program == "pwd" and not last.piped and not operands(last.args) and all(s.program in _CD for s in segs[:-1]):
            return last.cwd
        if all(s.program == "mktemp" for s in segs):
            return _new_temp(segs[0].args)
        if sub.source and all(s.piped for s in segs[1:]):
            names = sub.source
            # 只记完整解析过、由普通词组成的一段。变量、引号、通配、~、包装器和嵌套仍逐次拆。
            # 保留真正拆出的词，名单与词都只保存初值，后面写回的 verdict 不带到下一次。
            if (len(sub.segments) == 1 and not sub.nested and not last.wrappers and last.at == 0
                    and last.box is None and last.envs is None and not last.fed and not last.piped
                    and (self.cwd is None or type(self.cwd) is str) and names.cwd == last.cwd == self.cwd
                    and not last.writes and not last.reads and "\n" not in inner
                    and all(map(_PLAIN.fullmatch, inner.split()))
                    and all(w.listed is None for w in last.words + names.words)):
                self._literal_list = _LiteralOutput(inner, self.cwd, tuple(vars(w).copy() for w in last.words),
                                                   tuple(vars(w).copy() for w in names.words), names.narrowed, names.files)
            return _value(_UNKNOWN + mark + _UNKNOWN, listed=names)
        return None

    def array(self, inner):
        """X=(a b c) 的每一项；里面有连接符之类看不懂的 → None。"""
        if self.around.peek:
            return None
        line = inner.replace("\n", " ")
        if self.readonly and len(line) >= 256 and _PLAIN_ARGS.fullmatch(line):
            return tuple(_value(text) for text in line.split())
        segs = self.look("echo " + line).segments
        return tuple(_value(w.marked, w.glob, w.listed) for w in segs[0].words[1:]) if len(segs) == 1 else None

    def dollar(self, i, quoted):
        """处理 s[i] == '$'，返回下一个位置。"""
        s = self.s
        nxt = s[i + 1:i + 2]
        if nxt == "(":
            end = self.closing(i + 2, ")")
            inner = s[i + 2:end]
            if inner.startswith("("):  # $((算术))
                self.place(None, "$()", quoted)
            else:
                self.substitute(inner, "$()", quoted)
            return end + 1
        if nxt == "{":
            end = self.closing(i + 2, "}", quoted and bool(_WORD_OP.match(s, i + 2)))
            value = self.expand(s[i + 2:end])
            items = getattr(value, "items", None)
            if items is not None and s[end - 3:end] in ("[@]", "[*]"):
                self.place_items(items, quoted)
            else:
                self.place(value, "${}", quoted)
            return end + 1
        if nxt == "'" and not quoted:
            end = s.find("'", i + 2)
            while end > 0 and s[end - 1] == "\\":
                end = s.find("'", end + 1)
            end = len(s) if end < 0 else end
            body = s[i + 2:end]
            try:
                self.place(_PLACEHOLDERS.sub("\ufffd", body.encode("latin-1", "backslashreplace").decode("unicode_escape")))
            except (UnicodeDecodeError, ValueError):
                self.place(None, body)
            return end + 1
        if nxt == '"' and not quoted and not self.windows:    # $"…"：要翻译的文字，和普通双引号一样
            self.started = True
            return i + 1
        m = _NAME.match(s, i + 1)
        if m:
            self.place(self.lookup(m.group(0)), "$" + m.group(0), quoted)
            return m.end()
        if nxt and nxt in "0123456789@*#?$!-":
            known = self.params is not None and not any(function for _kind, _saved, _group, function in self.scopes)
            if known and isinstance(self.params, _Positional):
                self.params = self.params.values()
            if known and nxt in "@*":
                self.place_items(self.params[1:], quoted)
            elif known and nxt.isdigit():
                self.place((self.params + [""] * 10)[int(nxt)], quoted=quoted)
            else:
                self.place(None, "$" + nxt, quoted)
            return i + 2
        self.started = True
        self.buf.append("$")
        return i + 1

    def backtick(self, i, quoted=True):
        end = self.s.find("`", i + 1)
        end = len(self.s) if end < 0 else end
        self.substitute(self.s[i + 1:end], "``", quoted)
        return end + 1

    @dataclass(frozen=True, slots=True)
    class _LiteralLoops:
        """同一批已无待展开值的有名循环，保留逐层栈深。"""
        name: str
        floor: int
        values = ()
        again = True
        refed = False
        # 这里的起点紧接分号，不可能紧接 _repeat_windows_lists 要求的左括号。
        marks = None

    def _repeat_literal_loops(self, i, unit, seg, layout):
        s, stack = self.s, self.loops
        width, k, closing = len(unit), layout[0], layout[2] == "done"
        end = i
        if closing:
            while stack and stack[-1].name and not stack[-1].values and s.startswith(unit, end):
                frame = stack[-1]
                count = 1
                if isinstance(frame, self._LiteralLoops):
                    # 只在当前批次内计数，部分匹配时逐个核对；不越过上一层的名单或读取状态。
                    limit = min(len(stack) - frame.floor, max(1, 8192 // width))
                    if s.startswith(unit * limit, end):
                        count = limit
                    else:
                        while count < limit and s.startswith(unit, end + count * width):
                            count += 1
                del stack[-count:]
                self.repeats -= count * frame.again
                end += width * count
        elif (k + 1 < len(seg.words) and stack and stack[-1].again
                and stack[-1].name == seg.words[k + 1].text):
            # 同一名字已经由 _loop 写为 None。后续深度只增不减，预算保持不变。
            name = stack[-1].name
            end = _repeat_end(s, i, unit)
            count = (end - i) // width
            if name and unit.endswith(";"):
                stack.extend([self._LiteralLoops(name, len(stack))] * count)
            else:
                offset, nested = len(self.segments), len(self.nested)
                stack.extend(_Loop(name, [], i + (j + 1) * width, True, (offset + j, nested), False, None)
                             for j in range(count))
            self.repeats += count
        if end > i:
            self.pos += end - i
            self.segments.extend([seg] * ((end - i) // width))
            self.seg_start = end
        return end

    def _shell_lines(self, i, unit, seg):
        """连续单引号脚本。仅省去重复找 -c 和收尾，逐段生成导出环境，逐次交给内层外壳。"""
        head, words = seg._head, seg.words
        at, arg = head.at, words[-1]
        ps = head.program in _WIN_SHELLS and head.program != "cmd"
        if (at < 0 or head.program not in _SHELLS and not ps or head.program in _DASH_C
                or len(words) != at + 3 or words[-2].text != "-c"
                or any(w.text not in ("sudo", "doas") for w in words[:at])
                or not arg.raw.startswith("'") or arg.text.startswith(("-", "+")) or command_name(arg.text) in _NESTED):
            return i
        before, outer = words[:at], self.around
        while self.s.startswith(unit, i):
            ways = self.exported(before, words[at].text)
            self.segments.append(Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=head, envs=ways))
            if not ps:
                for way in ways:
                    # 这条分支已经逐段取得完整的导出表。保留每一段的独立参数和共享预算。
                    inherited = _Around(assigned=way["assigned"], loaded=way["loaded"], params=[],
                                        box=outer.box, budget=self.budget, old=outer.old, host=outer.host,
                                        turns=outer.turns, steps=outer.steps)
                    self.nested.append((arg.text, self.cwd, inherited))
            i += len(unit)
        self.pos, self.seg_start = i - 1, i
        self.before = self.assigned.copy()
        self.marks = (len(self.segments), len(self.nested))
        return i

    def _pipeline(self, i, unit, seg, program):
        """相邻同形管道。过滤方式已由上一段确认，每次仍保留输入来源和新的输出名单。"""
        source, width = self.source, len(unit)
        stable = source is seg.source
        listing = program == "ls" and not seg.args
        if not stable and not listing and (source is None or seg.source is None
                                           or program not in _GREPS and program not in ("head", "tail", "sed", "awk")):
            return i
        end = _repeat_end(self.s, i, unit)
        if end > i and self.s.startswith("|", end):  # 末尾的 || 仍按完整操作符解析
            end -= width
        if stable:
            self.segments.extend([seg] * ((end - i) // width))
        else:
            for _ in range(i, end, width):
                self.segments.append(Segment(seg.words, cwd=self.cwd, shell_cwd=self.cwd, _head=seg._head,
                                             source=source, piped=True, fed=True, fetched=self.fetched))
                words = [Word("*", glob=True)] if listing else source.words
                source = Names(words, source.narrowed, source.cwd, source.files)
        self.source, self.pos, self.seg_start = source, end - 1, end
        return end

    def _finish_reads(self, i, unit, line, literal):
        """没有下一轮的匿名循环。逐层出栈，保留每次重定向的独立名单和展开计数。"""
        raw, text = "<(" + literal.text + ")", _UNKNOWN + "<()" + _UNKNOWN
        _, nested, words = self._literal_source  # 前一段已调用 _listed(literal)
        while self.loops and not self.loops[-1].name and self.s.startswith(unit, i):
            self.repeats -= self.loops.pop().again
            marked = _spliced(text, "<()", self.budget)
            self.nested.append(nested)
            listed = Names(words, literal.narrowed, literal.cwd, literal.files)
            word = Word("<()", True, False, raw, marked, listed)
            self.segments.append(Segment(line.words, reads=[word], cwd=self.cwd, shell_cwd=self.cwd, _head=line._head))
            i += len(unit)
        self.pos, self.seg_start = i - 1, i
        return i

    def _repeat_reads(self, i, unit, seg):
        """连续 while read 的每一层都记录自己的起点和回灌位置。前一层已将相同名字设为未知。"""
        end, width = i, len(unit)
        offset, nested = len(self.segments), len(self.nested)
        state = (self.cwd, self.oldcwd, list(self.dirs), self.assigned.copy(), self.loaded)
        while self.s.startswith(unit, end):
            self.loops.append(_Loop("", [], end, True, (offset, nested), False, state))
            offset += 1
            end += width
        count = (end - i) // width
        self.repeats += count
        self.segments.extend([seg] * count)
        self.pos, self.seg_start = end - 1, end
        return end

    def _variable_args(self):
        """连续的普通词与独立的 $名字、$名字/路径。逐次读取动态值并计长，复杂值从原位置继续。"""
        words, seen, stable = self.seg.words, {}, {}
        fields = _FIELD.finditer(self.s)
        literal_at = None
        while (match := next(fields, None)) is not None:
            raw = match[0]
            fixed = stable.get(raw)
            if fixed is not None:
                # 收这些普通参数时不会赋值或切换目录。仍逐次扣费，超限时用当次展开后的词。
                value, mark, tail, previous, word = fixed
                expanded = _spliced(value, mark, self.budget)
                if expanded != previous:
                    word = make_word(expanded + tail, raw=raw)
                    stable[raw] = value, mark, tail, expanded, word
                if word.marked or self.windows:
                    words.append(word)
                    # 重复的「普通词 + 已固定的短变量」不会再查环境或切换目录。
                    # 只合并以空白结尾的完整字段对，每处展开仍计入长度预算。
                    at = match.end()
                    if (literal_at is not None and len(value or "") <= 20 and at < len(self.s)
                            and self.s[at] in " \t" and 0 < at - literal_at < 512):
                        unit = self.s[literal_at:at + 1]
                        start = at + 1
                        end = _repeat_end(self.s, start, unit)
                        if end > start:
                            count = (end - start) // len(unit)
                            charge = len(value or "")
                            for _ in range(count):
                                self.budget[1] -= charge
                            words.extend(words[-2:] * count)
                            fields = _FIELD.finditer(self.s, end)
                literal_at = None
                continue
            if raw not in seen:
                if len(seen) >= 128 or not _VARIABLE_FIELD.fullmatch(raw):
                    return match.start()
                if raw.startswith("~/"):
                    seen[raw] = "~", raw[1:], None
                elif raw.startswith("$"):
                    mark = _NAME.match(raw, 1)
                    seen[raw] = mark[0], raw[mark.end():], None
                else:
                    seen[raw] = "", "", Word(raw, raw=raw, marked=raw)
            name, tail, word = seen[raw]
            literal_at = None if name else match.start()
            if name:
                if name == "~":
                    home = _home()
                    if "=" in home or _PLACEHOLDERS.search(home):
                        self.start, self.started = match.start(), True
                        self.buf.append(home)
                        return self.start + 1
                    marked = home + tail
                else:
                    value = self.lookup(name)
                    if value is not None and (type(value) is not str or value and not _PLAIN.fullmatch(value)):
                        return match.start()
                    expanded = _spliced(value, "$" + name, self.budget)
                    marked = expanded + tail
                if word is None or word.marked != marked:
                    word = make_word(marked, raw=raw)
                    seen[raw] = name, tail, word
                    # 进程环境和主目录可能变化。Windows 外层传给 WSL 的变量还取决于前面的词。
                    if (name != "~" and (name in self.assigned or name in self.unset_unknown or name in ("PWD", "OLDPWD"))
                            and not (self.windows and name in self.cmd.env.own)):
                        stable[raw] = value, "$" + name, tail, expanded, word
            if word.marked or self.windows:
                words.append(word)
        return len(self.s)

    def _plain_wrappers(self, i):
        """管道末段只有包装词、字面量赋值和程序名。每个赋值仍在对应位置应用。"""
        if not _WRAPPER_FIELDS.fullmatch(self.s, i):
            return False
        words = self.s[i:].split()
        if not words or words[0] not in _WRAPPERS or not _PLAIN.fullmatch(words[-1]):
            return False
        prefix = words[:-1]
        wrappers = {"sudo", "doas", "env"}
        seen = set(prefix)
        assigned = seen - wrappers
        if not all(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=\w*", word) for word in assigned):
            return False
        fields = {w: Word(w, raw=w, marked=w) for w in seen | {words[-1]}}
        self.seg.words.extend(map(fields.get, words))
        values = {k: k.split("=", 1) for k in assigned}
        for text in prefix:
            if text in values:
                name, value = values[text]
                self.put(name, _value(value))
        # 前缀的三种包装词都不带位置参数。保留出现的包装词和最后一项，末词交给通用解析。
        if prefix:
            head = self.seg._head
            head.wrappers.update(seen & wrappers)
            head.wrapper = next(w for w in reversed(prefix) if w in wrappers)
            head.i = len(prefix)
        return True

    def _script_word(self, head, quote, last):
        """循环里的双引号脚本。每轮仍取当前变量、扣展开预算，只有值和写法都不变时才借用上次拆出的词。"""
        before, name, after = quote.groups()
        value = _spliced(self.lookup(name), "$" + name, self.budget) if name else ""
        plain = type(value) is str or (type(value) is _Value and not value.glob and value.listed is None and value.items is None)
        seg = self.seg
        seg._head, self.pos = head, quote.end() - 1
        if plain and last and last[0] is quote and last[1] == value:
            seg.words = last[2]
        else:
            self.start, self.started = quote.start(), True
            self.buf.append(before)
            if name:
                self._place_value(value, True)
                self.buf.append(after)
            self.end_word()
            arg = seg.words[-1]
            if len(seg.words) != head.at + 3 or arg.text.startswith(("-", "+")) or command_name(arg.text) in _NESTED:
                return None
        seg.shell_cwd = self.cwd
        seg.envs = self.exported(seg.words[:head.at], head.program)
        self.segments.append(seg)
        text = self._inner_text(seg.words[-1])
        for one in dict.fromkeys((text, self.percent(text) or text)) if self.windows else (text,):
            for way in seg.envs:
                self.nest(one, params=[], **way)
        self.assigned = self.before
        return (quote, value, seg.words) if plain else ()

    def _literal_run(self, i):
        """读入连续的字面量。只读模式在当前命令内复用语法；输入、函数表、循环和名单按本次状态处理。"""
        start, s, lines = i, self.s, self.lines
        previous = previous_cwd = last_args = last_scalar = last_quoted = last_script = None
        # 连续的独立字面量赋值。每个名字照原顺序赋值并成段，整串末尾再复制变量表。
        # Windows 下 cd=目录 等也可能是切换目录，交还完整流程。
        if not self.piped and not self.need_output:
            assign_head = None
            while (m := _ASSIGN_LINE.match(s, i)) and not _CMD_CD.match(m[1]):
                text, name, value = m.groups()
                self.put(name, _value(value))
                words = [Word(text, raw=text, marked=text)]
                # 每段都只有一个赋值词，没有程序或包装词。词和值仍各自独立。
                if assign_head is None:
                    assign_head = _Head(words)
                self.segments.append(Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=assign_head))
                i = m.end()
            if i != start:
                self.fetched, self.pos = 0, i - 1
                self.new_segment()
                return i
            if fields := _ASSIGN_VARIABLES.match(s, i, i + 512):
                # 只有连续的普通变量。逐个查当前值并计长，交给原收尾逻辑处理不确定值和作用域。
                self.start, self.started, self.assign = fields.start(1), True, True
                self.buf.append(fields[1] + "=")
                for name in fields[2].split("$")[1:]:
                    self.place(self.lookup(name), "$" + name, False)
                self.pos = fields.end() - 1
                return self._operator(";", self.pos)
        while i < len(s) and (self.cwd is None or type(self.cwd) is str):
            if i in self.prefixes:
                words, end, head, tail = self.prefixes[i]
                self.seg = Segment(list(words), cwd=self.cwd, piped=self.piped)
                self.pos = end - 1
                if (self.script_at and i == self.script_at[0] and not self.piped and not self.need_output
                        and not self.functions and not self.fetched and self.group == (False, 0)):
                    last_script = self._script_word(self.script_at[1], self.script_at[2], last_script)
                    if last_script is None:
                        return self._operator(";", self.pos)
                    i = self.seg_start = self.pos + 1
                    self.before = self.assigned.copy()
                    self.marks = (len(self.segments), len(self.nested))
                    continue
                if head is None or self.piped or self.need_output or self.functions:
                    return end
                # 同一位置的最后一个参数是单变量。逐次查询、展开、扣费与拆词。
                # 动态参数可能再启动一个外壳，这时必须回到完整的收段流程。
                self.seg._head = head
                self.start = self.pos = end
                name, prefix, quoted, suffix = tail.groups()
                scalar = None
                variable = quoted or name
                value = _spliced(self.lookup(variable), "$" + variable, self.budget)
                plain = type(value) is str or (type(value) is _Value and not value.glob and value.listed is None and value.items is None)
                if quoted:
                    # 同一处引号中的普通变量，前后字面量固定。逐次取值、扣费，只复用前次已核对的相同参数。
                    if plain and last_quoted and last_quoted[0] is tail and last_quoted[1] == value:
                        self.seg.words = last_args.words
                    else:
                        self.started = True
                        self.buf.append(prefix)
                        self._place_value(value, True)
                        self.buf.append(suffix)
                else:
                    if plain:
                        scalar = id(head), name, value
                    if scalar is not None and last_scalar and scalar == last_scalar[0]:
                        self.seg.words = last_scalar[1]
                    else:
                        self._place_value(value, False)
                self.pos = tail.end() - 1
                self.end_word()
                # 保留语句顺序和每次检查。来源名单的内容不能复用。
                single = len(self.seg.words) == len(words) + 1 and self.seg.words[-1].listed is None
                if (last_scalar and self.seg.words is last_scalar[1]) or (last_args and self.seg.words is last_args.words):
                    pass
                elif single and last_args and last_args._head is head and self.seg.words[-1] == last_args.words[-1]:
                    self.seg.words = last_args.words
                else:
                    args = self.seg.words[len(words):]
                    texts = (w.text for w in args)
                    if len(args) >= 16:
                        texts = dict.fromkeys(texts)
                    if any(command_name(text) in _NESTED for text in texts):
                        return self._operator(";", self.pos)
                    if single:
                        last_args = self.seg
                        last_quoted = (tail, value) if quoted and plain else None
                    if scalar is not None and not self.around.marks:
                        last_scalar = scalar, self.seg.words
                self.seg.shell_cwd = self.cwd
                self.segments.append(self.seg)
                self.fetched = max(_FETCHERS.get(head.program, 0), self.fetched if head.program in _CLOSERS else 0)
                i = self.seg_start = self.pos + 1
                self.before = self.assigned.copy()
                self.marks = (len(self.segments), len(self.nested))
                continue
            if i in self.line_at:
                line, inner, op, previous = self.line_at[i]
                pipe, length, previous_cwd = op == "|", len(previous), self.cwd
            elif not previous or self.cwd != previous_cwd or not s.startswith(previous, i):
                match = _LINE.match(s, i, i + 2048)
                if match:
                    raw, inner, op = match.groups()
                    if not op and match.end() != len(s):
                        break
                    key = raw
                    line = lines.get(key)
                    if line is None:
                        line = _literal_line(raw, self.cwd, self.windows)
                else:
                    match = _QUOTED_END.match(s, i, i + 512)
                    if not match:
                        prefix = _PLAIN_PREFIX.match(s, i, i + 384)
                        if not prefix:
                            break
                        raw = prefix.group(1)
                        line = lines.get(raw)
                        if line is None:
                            line = _literal_line(raw, self.cwd, self.windows)
                            if len(lines) < 64:
                                lines[raw] = line
                        # 只取完整的普通词前缀，变量、引号和后面的词交回原分析器。
                        if len(self.prefixes) < 64:
                            base, _, reads, loop = line
                            tail = (loop and not loop[1] and loop[2] not in ("for", "select", "done")
                                    and reads is None and not base._head.wrappers
                                    and _LAST_VARIABLE.match(s, prefix.end()))
                            self.prefixes[i] = base.words, prefix.end(), base._head if tail else None, tail
                            if not loop and self.loops and base.program in _SHELLS and base.program not in _DASH_C:
                                at, words = base.at, base.words
                                if (len(words) == at + 2 and (at == 0 or at == 1 and words[0].text == "do")
                                        and words[at].text == base.program and words[-1].text == "-c"
                                        and not base.wrappers and not base.dirs
                                        and (arg := _SCRIPT_WORD.match(s, prefix.end(), prefix.end() + 2048))):
                                    self.script_at = i, base._head, arg
                            if tail and tail[1] and tail[1] in self.assigned and not self.piped and not self.need_output and not self.functions:
                                # line 已改为含变量的前缀，不能再用上一条完整行作命中条件。
                                previous = None
                                # 参数只含一个独立的变量。首遍与回到同一位置时，共用上方逐次展开和扣费的流程。
                                continue
                        self.seg = Segment(list(line[0].words), cwd=self.cwd, piped=self.piped)
                        self.pos = prefix.end() - 1
                        return prefix.end()
                    raw, quoted, op = match.groups()
                    inner, key = None, (raw, quoted)
                    line = lines.get(key)
                    if line is None:
                        text = quoted[1:-1]
                        if _ASSIGN.match(text) or _PLACEHOLDERS.search(text):
                            break
                        words = [Word(t, raw=t, marked=t) for t in raw.split()]
                        words.append(Word(text, raw=quoted, marked=text))
                        line = Segment(words, _head=_Head(words)), None, None, None
                if len(lines) < 64:
                    lines[key] = line
                pipe = op == "|"
                previous, previous_cwd = match.group(), self.cwd
                length = len(previous)
                if self.loops and len(self.line_at) < 512:
                    self.line_at[i] = line, inner, op, previous
            if pipe and s.startswith("|", i + length):
                break
            literal = self._literal_list
            if inner and (not literal or literal.text != inner or literal.cwd != self.cwd or type(literal.cwd) is not type(self.cwd)):
                break
            seg, name, reads, loop = line
            if (op == "&" and (self.windows or s.startswith(("&", ">"), i + length) or self.piped or self.need_output
                              or inner or self.functions or not loop or loop[1] or reads is not None
                              or loop[2] in ("for", "select", "done"))):
                break
            if loop is None:
                if inner or not op or op == "\n":
                    break
                if (op == ";" and not self.piped and not self.need_output and not self.windows and not self.functions
                        and not self.fetched and not self.loops and s.startswith(previous, i + length)):
                    end = self._shell_lines(i, previous, seg)
                    if end > i:
                        i = end
                        continue
                # 只复用原词。cd、嵌套外壳、每次导出的变量等仍由完整收段流程处理。
                self.seg = Segment(seg.words, cwd=self.cwd, piped=self.piped, _head=seg._head)
                self.pos = self.start = i + length - 1
                return self._operator(op, self.pos)
            program = seg._head.program
            called = self.functions.get(name) if self.functions and name is not None else None
            if inner or called or self.piped or self.cwd != seg.cwd:
                seg = Segment(seg.words, cwd=self.cwd, shell_cwd=self.cwd, _head=seg._head, called=called is not None, piped=self.piped,
                              source=self.source if self.piped else None, fed=self.piped, fetched=self.fetched if self.piped else 0)
            if inner:
                # 输入词仅由固定标记及一份全新的名单组成，不经中间变量转写。展开计长仍逐次扣除。
                listed = self._listed(literal)
                marked = _spliced(_UNKNOWN + "<()" + _UNKNOWN, "<()", self.budget)
                seg.reads.append(Word("<()", True, False, "<(" + inner + ")", marked, listed))
            self.pos, self.seg = i + length - bool(op), seg
            self.segments.append(seg)
            if called:
                self._call(called, seg, not pipe and not self.piped)
            elif reads is not None:
                self._read_into(seg, program, reads)
            self.source = _prints(seg) if self.need_output else None
            if self.fetched or seg.fetched or program in _FETCHERS:
                self.fetched = max(seg.fetched, _FETCHERS.get(program, 0), self.fetched if program in _CLOSERS else 0)
            if loop[1] == 1 and loop[2] not in ("for", "select", "done"):
                self._enter("", [], True)
                back = None
            elif loop[1] or loop[2] in ("for", "select"):
                back = self._loop(seg, loop)
            else:
                back = self._next_round(seg) if loop[2] == "done" and self.loops else None
            self.piped = back is None and pipe
            i = self.seg_start = i + length if back is None else back
            if (op == ";" and loop[1] == 1 and loop[2] == "read" and program == "read"
                    and reads is not None and not self.need_output and seg is line[0] and not self.functions
                    and not self.fetched and not seg.reads and not self.loops[-1].refed
                    and self.refeed is None and s.startswith(previous, i)):
                i = self._repeat_reads(i, previous, seg)
            if (inner and op == ";" and back is None and loop[2] == "done" and not loop[1]
                    and not self.need_output and not self.functions and not self.fetched and reads is None
                    and self.refeed is None and self.budget[0] <= 0 and self.loops and s.startswith(previous, i)):
                i = self._finish_reads(i, previous, line[0], literal)
            if (pipe and seg.piped and back is None and not self.functions and not inner and reads is None
                    and seg.fetched == self.fetched and not loop[1] and loop[2] not in ("for", "select", "done")
                    and s.startswith(previous, i)):
                i = self._pipeline(i, previous, seg, program)
            exhausted = called and self.budget[0] <= 0 and seg.cwd is None and self.cwd is None and self.loaded and not seg.piped
            if (op in (";", "&", "\n") and not self.need_output and not self.fetched
                    and (seg is line[0] and not self.functions or exhausted)
                    and not loop[1] and loop[2] not in ("for", "select", "done")
                    and reads is None and not seg.reads and s.startswith(previous, i)):
                end = _repeat_end(s, i, previous)
                if op == "&" and s.startswith(("&", ">"), end):
                    end -= length
                self.segments.extend([seg] * ((end - i) // length))
                self.pos, self.seg_start, i = end - 1, end, end
            # 只读字面量已拆过。相邻且完全相同的循环头在名单已降级为未知值时，
            # 只重复压栈。done 只合并没有下一轮、无需回灌的有名循环。
            if (back is None and op == ";" and not loop[1] and loop[2] in ("for", "select", "done")
                    and not self.need_output and seg is line[0] and not self.functions and not self.fetched
                    and not seg.reads and reads is None and self.refeed is None
                    and s.startswith(previous, i)):
                i = self._repeat_literal_loops(i, previous, seg, loop)
            self.before = self.assigned.copy()
            self.marks = (len(self.segments), len(self.nested))
        if start != i:
            self.new_segment()
            self.seg_start = i
        return i

    # —— 主循环 ——
    def _plain_sets(self):
        """Windows 连续 set 赋值。只省去普通词的逐字扫描，每一段仍按当时的变量表展开和赋值。"""
        i = 0
        while match := _PLAIN_SET.match(self.s, i):
            words = [Word(t, raw=t, marked=t) for t in match.groups()]
            seg = Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=_Head(words))
            self.segments.append(seg)
            self._loads(seg, "set")
            i = match.end()
        if i:
            self.pos = i - 1
            self.new_segment()
        return i

    def _walk_dirs(self, unit, directory):
        """连续进入子目录。每次都建立带本次目录的新段，保留目录切换顺序。"""
        words = [Word(t, raw=t, marked=t) for t in (unit.split()[0], directory)]
        head = _Head(words)
        self.cmd.cwd = self.cwd
        for index in range(len(self.s) // len(unit)):
            self.segments.append(Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=head))
            if not self.cwd:
                self.cmd.cwd = _UNKNOWN * 2
            if not index or self.cmd.cwd.endswith("/") or not (self.cmd.cwd.startswith("/") or _DRIVE.match(self.cmd.cwd)):
                self.cmd.enter(directory)
            else:
                self.cmd.cwd += "/" + directory
            self._moved(self.cmd.cwd)


    def run(self, i=0):
        s, n = self.s, len(self.s)
        if self.readonly and not i and not self.depth and n >= 256 and not s.strip(" \t\n;|&"):
            return
        if self.readonly and not i and not self.depth and n >= 256 and not self.around.marks and "\n" not in s:
            if args := _literal_args(s):
                self.seg.words.extend(args)
                i = n
            elif "{" in s and "," in s and _BRACE_WORD.fullmatch(s):
                marked = s.replace("{", _OPEN).replace("}", _CLOSE).replace(",", _COMMA)
                self.seg.words.extend(make_word(word, raw=s) for word in _expand_braces(marked))
                i = n
            elif ("&" not in s and ";" not in s and not self.around.box and (s.count("$") >= 8 or s.count("~/") >= 8)):
                i = self._variable_args()
        edge, width, prior = -1, 0, None
        if (self.readonly and not i and not self.depth and n >= 256 and not self.need_output and not self.functions
                and not self.around.box and not self.around.marks and not self.around.fed and not self.around.fetched
                and (group := re.match(r"([a-zA-Z_][\w-]*)[ \t]*\(", s)) and s.startswith(group[0], group.end())):
            seg, _, reads, loop = _literal_line(group[1], self.cwd, self.windows)
            if (loop and not loop[1] and loop[2] not in ("for", "select", "done") and reads is None
                    and not seg.wrappers and seg.program not in _FETCHERS):
                while s.startswith(group[0], i + group.end()):
                    self.segments.append(seg)
                    self._open("(")
                    i += group.end()
                self.pos = i - 1
                self.new_segment()
        if (self.readonly and not self.windows and not i and not self.depth and n >= 256
                and s.startswith("cd ") and not self.around.box and not self.around.marks
                and not self.around.fed and not self.around.fetched and self.around.items is None
                and (cd := _FLAT_CD.match(s)) and ";" in cd[0]
                and len(s) % cd.end() == 0 and cd[0] * (len(s) // cd.end()) == s):
            words = [Word(t, raw=t, marked=t) for t in ("cd", cd[1])]
            head = _Head(words)
            for _ in range(len(s) // cd.end()):
                self.segments.append(Segment(words, cwd=self.cwd, shell_cwd=self.cwd, _head=head))
                here = self.cwd
                self._moved(here + "/" + cd[1] if here and here.endswith("/" + cd[1]) and
                            (here.startswith("/") or _DRIVE.match(here)) and "//" not in here and "/." not in here
                            else _cd_target(words[1], here))
            return
        if (self.readonly and self.windows and not i and not self.depth and not self.need_output
                and not self.around.box and not self.around.assigned and not self.around.marks
                and not self.around.fed and not self.around.fetched and self.around.items is None):
            edge, width = _cycle(s, ";&")
            if width:
                unit = s[:width]
                if any(name in os.environ or name.upper() in ("HOME", "PWD", "OLDPWD")
                       for name in _FLAT_VAR.findall(unit)):
                    edge = -1
                elif cd := _FLAT_CD.fullmatch(unit):
                    return self._walk_dirs(unit, cd.group(1))
            elif n >= 256 and not self.functions and "&" in s and s[0] in "sS \t":
                i = self._plain_sets()
        while True:
            if i == edge:
                i, edge, prior = _repeat_flat(self, i, width, prior)
            if i >= n:
                self.pos = n
                i = self.end_segment()
                if i is None:
                    self._run_traps()          # 先走这个：trap 里带着参数调用的函数，不用再当「参数不知道」走一遍
                    self._uncalled()
                    self._run_traps()          # 没见着谁调用的函数里，可能又设了 trap
                    return
                self.seg_start = i
                continue
            if (self.readonly and i == self.seg_start and i and s[i - 1] == "(" and not self.around.marks
                    and self.start is None and not self.started and not self.seg.words and not self.redirect
                    and (end := s.find(")", i, i + 65536)) >= i + 256 and _PLAIN_ARGS.fullmatch(s, i, end)):
                self.seg.words.extend(_literal_args(s[i:end]))
                i = end
                continue
            if (self.readonly and s[i] in "{}" and n >= 256 and edge < 0 and i == self.seg_start
                    and self.start is None and not self.started and not self.seg.words and not self.seg.reads
                    and not self.seg.writes and not self.heredocs and not self.redirect and not self.herestring
                    and not self.loops and not self.traps and not self.function and not self.piped
                    and not self.need_output and (group := _GROUP_BRACE.match(s, i))):
                # 连续的分组符之间没有命令。每层仍然单独保存和恢复状态，只在最后建立下一个空段。
                while group:
                    if group[1] == "{":
                        self._open("{")
                    elif self.scopes and self.scopes[-1][0] == "{":
                        self._close()
                    i = group.end()
                    group = _GROUP_BRACE.match(s, i)
                self.pos = i - 1
                self.new_segment()
                continue
            if (self.readonly and s[i] in "()" and i == self.seg_start and self.start is None and not self.started
                    and not self.seg.words and not self.seg.reads and not self.seg.writes and not self.heredocs
                    and not self.redirect and not self.herestring and not self.loops and not self.traps
                    and not self.function and not self.piped and not self.need_output and s.startswith(s[i] * 2, i)):
                if s[i] == "(":
                    # 最后一个 ( 可能是函数定义，交给普通流程识别。
                    while s.startswith("((", i):
                        self._open("(")
                        i += 1
                elif self.scopes and self.scopes[-1][0] == "(":
                    while s.startswith(")", i) and self.scopes and self.scopes[-1][0] == "(":
                        _kind, self.cwd, self.oldcwd, self.dirs, self.assigned, self.loaded = self._close()
                        i += 1
                else:
                    i += 1
                self.pos = i - 1
                self.new_segment()
                continue
            # 到函数调用深度上限后，普通函数头只标记下一层作用域。每个括号仍逐一入栈或出栈。
            if (self.depth >= _MAX_CALLS and i == self.seg_start and self.start is None and not self.started
                    and not self.redirect and not self.seg.words and not self.seg.reads and not self.seg.writes
                    and not self.herestring and not self.heredocs and (scope := _FUNCTION_SCOPE.match(s, i))):
                self.pos = scope.end() - 1
                if s[self.pos] == "{":
                    self.function = True
                i = self._braces(s[self.pos], self.pos)
                unit = scope[0]
                if self.readonly and s.startswith(unit, i):
                    while s.startswith(unit, i):
                        if unit[-1] == "{":
                            self.function = True
                            self._open("{")
                        elif self.scopes and self.scopes[-1][0] == "{":
                            self._close()
                        i += len(unit)
                    self.pos = i - 1
                    self.new_segment()
                continue
            if (self.lines is not None and i == self.seg_start and self.start is None and not self.started and not self.redirect
                    and self.group == (False, 0) and not self.seg.words and not self.seg.reads
                    and not self.seg.writes and not self.herestring and not self.heredocs):
                after = self._literal_run(i)
                if after != i:
                    i = after
                    continue
                if (self.piped and n - i >= 256 and s.startswith(("sudo ", " sudo ", "env ", " env ", "doas ", " doas "), i)
                        and self._plain_wrappers(i)):
                    i = n
                    continue
            c = s[i]
            if self.readonly and self._literal_list and c in "$<" and s.startswith("(", i + 1):
                after = self._repeat_output(i)
                if after > i:
                    i = after
                    continue
            self.pos = i
            if self.start is None:
                self.start = i
            plain = _PLAIN.match(s, i)
            if plain:
                end = plain.end()
                # 普通词后是空白、分隔符或末尾：原文就是词本身，不必拆开再拼。
                # 引号、变量、重定向和相连的片段仍由 end_word 收词。
                if (self.start == i and not self.started and not self.redirect and not self.around.marks
                        and (end == n or s[end] in " \t\n;|)")):
                    text = plain.group(0)
                    self.seg.words.append(Word(text, raw=text, marked=text))
                    if end < n and s[end] == ";":
                        # 已识别分号，保留下轮开头的位置和完整的操作符处理。
                        self.pos = self.start = end
                        i = self._operator(";", end)
                    else:
                        self.start = None
                        i = end + 1 if end < n and s[end] in " \t" else end
                    continue
                # 只有名字和字面量值时，没有加号、展开、引号或重定向。
                # 是否真的赋值和前面包了几层程序仍由当前段决定。
                if (end < n and s[end] == "=" and self.start == i and not self.started and not self.redirect
                        and not self.around.marks and _NAME.fullmatch(s, i, end) and (value := _PLAIN_ASSIGN.match(s, end))):
                    target, end = plain.group(), value.end()
                    text = s[i:end]
                    self.seg.words.append(Word(text, raw=text, marked=text))
                    if self.seg.program in _DECLARES:
                        self.put(target, _value(value.group(1)))
                    self.start = None
                    i = end + 1 if end < n and s[end] in " \t" else end
                    continue
                self.started = True
                self.buf.append(plain.group(0))
                i = end
            elif c == "\n":
                back = self.end_segment()
                i = self._skip_heredocs(i + 1) if self.heredocs else i + 1
                i = self.seg_start = i if back is None else back
            elif c.isspace():
                self.end_word()
                i += 1
            elif c == "\\":
                if s[i + 1:i + 2] == "\n":
                    i += 2
                    continue
                self.started = True
                if self.windows and s[i + 1:i + 2] == "&":      # cmd 不拿反斜杠转义：cd\&&命令、cd /d C:\&命令
                    i += 1
                    continue
                self.buf.append(s[i + 1:i + 2])
                i += 2
            elif c == "'":
                end = s.find("'", i + 1)
                end = n if end < 0 else end
                self.started = True
                self.buf.append(s[i + 1:end])
                i = end + 1
            elif c == '"':
                i = self._double_quoted(i + 1)
            elif c == "$":
                i = self.dollar(i, False)
            elif c == "`":
                i = self.backtick(i, False)
            elif c == "#" and not self.started:
                end = s.find("\n", i)
                i = n if end < 0 else end
                self.start = None
            elif c in "<>" or (c == "&" and s[i + 1:i + 2] == ">"):
                i = self._redirect(i)
            elif c == "(" and self.started and self.equals == len(self.buf) and self.assign:
                end = self.closing(i + 1, ")")           # X=(a b c)：数组
                inner = s[i + 1:end]
                self.nest(inner)
                self.items = self.array(inner)
                self.place(self.items[0] if self.items else None, "()")
                i = end + 1
            elif c in ";&|()":
                i = self._operator(c, i)
            else:
                if c == "~" and (not self.started or 0 < self.equals == len(self.buf)):  # X=~/a 也展开
                    i = self._tilde(i)
                    continue
                if not self.started and c in "{}" and (i + 1 >= n or s[i + 1].isspace() or s[i + 1] in ";&|"):
                    i = self._braces(c, i)
                    continue
                if c == "=" and not self.equals:         # 每个词只看第一个等号
                    self.equals = len(self.buf) + 1
                    if _NAME.fullmatch("".join(self.buf).removesuffix("+")):
                        self.assign = self.seg.program in _DECLARES and self.seg.wrappers <= _SAME_SHELL
                    else:
                        self.equals = -1
                self.started = True
                self.glob = self.glob or c in "*?["
                self.buf.append(c if self.assign else {"{": _OPEN, ",": _COMMA, "}": _CLOSE}.get(c, c))
                i += 1

    def _operator(self, c, i):
        """; & | ( )：收一段，返回下一个位置。"""
        s = self.s
        define = _FUNCTION.match(s, i) if c == "(" else None
        if define:                       # 名字() { …; }：函数。名字不是在跑的命令
            self.end_word()
            words = self.seg.words
            after = self._define(define.end())
            if after is not None:
                return after
            if len(words) == 1 or (len(words) == 2 and words[0].text == "function"):
                self.new_segment()
                self.function = True
                return define.end()
        single = c in "&|" and s[i + 1:i + 2] != c and (i == 0 or s[i - 1] not in "&|")
        back = self.end_segment(alone=single and not (self.windows and c == "&"))   # Windows 的 & 是「接着跑下一条」
        if back is not None:
            self.seg_start = back
            self.heredocs = []
            return back
        if single and c == "|":
            self.piped = self.seg.piped = True
        if c == "(":       # 子外壳：里面的 cd 和赋值出了括号就不算数
            self._open("(")
        elif c == ")" and self.scopes and self.scopes[-1][0] == "(":
            for trap in self.traps:
                if trap[2] is None and trap[1] >= self.subshells():
                    trap[2] = (self.cwd, dict(self.assigned), self.loaded)
            _kind, self.cwd, self.oldcwd, self.dirs, self.assigned, self.loaded = self._close()
            self.new_segment()
            if self.windows and self.readonly and self.loops:
                return self._repeat_windows_lists(i + 1)
        return i + 1

    def _repeat_windows_lists(self, after):
        """已按两种语法处理的同形列表。只复用普通词，命令提示符仍会完整展开列表。"""
        s = self.s
        if (not self.loops or self.scopes or self.need_output or self.functions or self.traps
                or self.fetched or self.group != (False, 0) or self.refeed is not None or self.around.box
                or self.around.marks or after >= len(s)):
            return after
        frame = self.loops[-1]
        if (not frame.again or not frame.name or frame.values or frame.refed
                or frame.marks != (len(self.segments) - 2, len(self.nested))):
            return after
        matched = _LITERAL_GROUP.match(s, after, after + 512)
        if not matched or matched[1] != frame.name:
            return after
        unit = matched.group()
        width = len(unit)
        start = after - width
        if (start <= 0 or s[start - 1] != ")" or not s.startswith(unit, start)
                or frame.start != start + unit.index("(") + 1):
            return after
        head, body = self.segments[-2:]
        if ([w.raw for w in head.words] != unit[:unit.index("(")].split()
                or [w.raw for w in body.words] != unit[unit.index("(") + 1:-1].split()
                or head.program not in ("for", "select") or head.wrappers or body.wrappers
                or body._head.at != 0 or body.program in _BODY_STATE or body.program in _FETCHERS
                or any(command_name(w.text) in _NESTED for w in body.words)
                or any(seg.box or seg.reads or seg.writes or seg.piped or seg.called or seg.cwd != self.cwd
                       for seg in (head, body))):
            return after
        end = matched.end()
        while s.startswith(unit, end):
            end += width
        count = (end - after) // width
        offset, nested = frame.marks
        self.loops.extend(_Loop(frame.name, [], frame.start + j * width, True,
                                (offset + j * 2, nested), False, None) for j in range(1, count + 1))
        self.segments.extend([head, body] * count)
        self.repeats += count
        self.pos = end - 1
        self.seg_start = end
        self.marks = (len(self.segments), nested)
        return end

    def _open(self, kind):
        """进一层 ( 或 {：管道喂进来的东西，里面第一条就能读到。"""
        saved = (kind, self.cwd, self.oldcwd, list(self.dirs), dict(self.assigned), self.loaded)
        self.scopes.append((kind, saved, self.group, self.function))
        if self.piped:
            self.group = (True, max(self.fetched, self.group[1]))
        self.repeats += self.function
        self.piped = self.seg.piped = self.function = False

    def _close(self):
        _kind, saved, self.group, function = self.scopes.pop()
        self.repeats -= function
        return saved

    def _braces(self, c, i):
        """{ …; } 分组。"""
        if c == "{" and self.seg.words and self.seg.words[0].text == "function":
            after = self._define(i)
            if after is not None:
                return after
            self.function = True
        back = self.end_segment()
        if back is not None:
            self.seg_start = back
            return back
        if c == "{":
            self._open("{")
        elif self.scopes and self.scopes[-1][0] == "{":
            self._close()
        self.piped = self.seg.piped = False
        return i + 1

    def _double_quoted(self, i):
        s, n = self.s, len(self.s)
        self.started = True
        # 较长的双引号参数，只有转义过的美元符号。遇到其它转义或展开就逐字读。
        if n - i >= 256 and (end := s.find('"', i)) >= i + 128:
            plain = s[i:end].replace("\\$", "")
            if "\\" not in plain and "$" not in plain and "`" not in plain:
                self.buf.append(s[i:end].replace("\\$", "$"))
                return end + 1
        while i < n:
            c = s[i]
            if c == '"':
                return i + 1
            plain = _IN_QUOTES.match(s, i)
            if plain:
                self.buf.append(plain.group(0))
                i = plain.end()
            elif c == "\\" and s[i + 1:i + 2] in ('"', "\\", "$", "`"):
                self.buf.append(s[i + 1])
                i += 2
            elif c == "$":
                i = self.dollar(i, True)
            elif c == "`":
                i = self.backtick(i)
            else:
                self.buf.append(c)
                i += 1
        return n

    def _tilde(self, i):
        s, j = self.s, i + 1
        while j < len(s) and (s[j].isalnum() or s[j] in "._-+"):
            j += 1
        self.started = True
        name = s[i + 1:j]
        if not name:
            self.buf.append(_home())
        elif name in "+-":
            self.place(self.lookup("PWD" if name == "+" else "OLDPWD"), "~" + name)
        else:
            expanded = os.path.expanduser("~" + name)
            self.buf.append(expanded)
        return j

    def _redirect(self, i):
        s = self.s
        if self.started and len(self.buf) == 1 and self.buf[0].isdigit():
            self.reset_word()  # 2>file 里的 2
        self.end_word()
        # 连续相同的单字符重定向后只有横向空白。没有目标词可收，保留末次方向和空白位置。
        if (self.readonly and s[i] in "<>" and i + 3 < len(s) and s[i + 1] in " \t"
                and s.startswith(s[i:i + 2], i + 2)):
            self.redirect = s[i]
            end = _repeat_end(s, i, s[i:i + 2])
            self.pos = end - 1
            return end
        m = re.compile(r"&>>?|<<<|<<-?|<&|<>|<\(|>\(|>>|>\||>&|<|>").match(s, i)
        op, i = m.group(0), m.end()
        if op in ("<(", ">("):
            end = self.closing(i, ")")
            inner, value = s[i:end], None
            if op == ">(":       # curl … | tee >(bash)：里面那条读的就是这一段的内容
                came = self.fetched if self.seg.piped else 0
                self.nest(inner, fed=True, fetched=max(came, self.group[1], _FETCHERS.get(self.seg.program, 0)))
            else:
                value = self._known_output(inner, op + ")")
                if value is None:
                    self.nest(inner)
                    value = self.output(inner, op + ")")
            self.start = self.pos
            self.place(value if getattr(value, "listed", None) else None, op + ")")
            return end + 1
        if op in ("<<", "<<-"):
            self.redirect = "<<"
        elif op in ("<", "<<<"):
            self.redirect = op
        elif op == "<&" or (op == ">&" and re.match(r"\s*(?:\d+|-)(?=$|[\s;&|)])", s[i:i + 16])):
            self.redirect = "&"  # 2>&1、>&-、<&3：只是并到别的输入输出口，不读写文件
        else:
            self.redirect = ">"
        return i

    def _skip_heredocs(self, i):
        """<<EOF 的正文不是命令；喂给外壳的才当命令再拆：记号所在的那段、管道后面的、跑它写出的那个文件的、这一行最后一段。"""
        s = self.s
        for mark, quoted, seg, k in self.heredocs:
            body = []
            while i < len(s):
                end = s.find("\n", i)
                end = len(s) if end < 0 else end
                line = s[i:end]
                i = end + 1
                if line.strip("\t") == mark:
                    break
                body.append(line)
            body, wrote = "\n".join(body), {w.text for w in seg.writes}
            here = self.segments[k if seg.words else max(0, k - 1):] or self.segments[-1:]      # { bash; } <<EOF：看前一段
            runs = [x for x in here if x.program in _SHELLS and (x is here[0] or x is here[-1] or x.fed or wrote & {w.text for w in x.words})]
            for x in runs[:1] + runs[1:][-1:]:
                for way in (x.envs or [{"assigned": {}}]) if quoted else [{}]:
                    self.nest(body, x.cwd, **way)
            if not runs and not quoted:
                self._runs_in_doc(body)
        self.heredocs = []
        return min(i, len(s))

    def _runs_in_doc(self, body):
        """记号没加引号：正文里的 $(…) 和反引号，外层会先跑。"""
        sub, i = _Parser(body, self.cwd, self.inherit()), 0
        while m := _RUNS_IN_DOC.search(body, i):
            i = m.end() if m.group()[0] == "\\" else sub.dollar(m.start(), True) if m.group()[0] == "$" else sub.backtick(m.start())
        self.nested += sub.nested


_NATIVE_ENV = os.environ if type(os.environ) is getattr(os, "_Environ", None) and sys.implementation.name == "cpython" else None
_ENCODE_KEY = getattr(_NATIVE_ENV, "encodekey", None)
_DECODE_KEY = getattr(_NATIVE_ENV, "decodekey", None)
_DECODE_VALUE = getattr(_NATIVE_ENV, "decodevalue", None)
if not (_ENCODE_KEY and _DECODE_KEY and _DECODE_VALUE):
    _NATIVE_ENV = None


def _environment_data():
    """CPython 的当前原始变量表。只读，取值时沿用原有的解码器。其他实现走公开接口。"""
    env = os.environ
    if (env is not None and env is _NATIVE_ENV and env.encodekey is _ENCODE_KEY and env.decodekey is _DECODE_KEY
            and env.decodevalue is _DECODE_VALUE and type(getattr(env, "_data", None)) is dict):
        return env._data
    return None


def _environment_has(name):
    """每次询问当前环境。原生表只查键，避免在未设置时构造异常并解码无关值。"""
    data = _environment_data()
    return _ENCODE_KEY(name) in data if data is not None else name in os.environ


def _decoded_environment(snapshot):
    """直接解码这一份独立快照。避免枚举键后再逐个编码、查表。"""
    return {_DECODE_KEY(k): _DECODE_VALUE(v) for k, v in snapshot.items()}


def _windows_env(env=None, home=None):
    """Windows 上的环境变量。没有的按主目录推：在别的系统上判 Windows 的命令也说得清。"""
    home = _home() if home is None else home
    drive, tail = (home[:2], home[2:]) if _DRIVE.match(home) else ("", home)
    local = home + "\\AppData\\Local"
    usual = {"USERPROFILE": home, "HOMEDRIVE": drive, "HOMEPATH": tail, "APPDATA": home + "\\AppData\\Roaming", "LOCALAPPDATA": local, "TEMP": local + "\\Temp",
             "TMP": local + "\\Temp", "PUBLIC": "C:\\Users\\Public", "SYSTEMDRIVE": "C:", "SYSTEMROOT": "C:\\Windows", "WINDIR": "C:\\Windows", "PROGRAMDATA": "C:\\ProgramData",
             "ALLUSERSPROFILE": "C:\\ProgramData", "PROGRAMFILES": "C:\\Program Files", "PROGRAMW6432": "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)"}
    if env is None:
        data = _environment_data()
        if data is not None:
            # 只遍历这次调用取到的新快照。只需 Windows 写法时，解码与折叠键名一次完成。
            current = {_DECODE_KEY(k).upper(): _DECODE_VALUE(v) for k, v in data.copy().items()}
            return _Env({**usual, **current})
        env = os.environ
    return _Env({**usual, **{k.upper(): v for k, v in env.items()}})


def _envs_inside(seg, windows, memo=None, *, readonly=False):
    """sh 里起的 cmd、PowerShell 拿得到哪些变量：一组，逐份都判，取更重的。
    macOS / Linux 上名字分大小写，也没有 TEMP、APPDATA 这些，没有就是空的；命令像是照着 Windows 写的，所以按 Windows 的缺省值也算一份。"""
    for way in seg.envs or [{"assigned": {}, "loaded": False}]:
        data = _environment_data() if memo is not None else None
        if data is not None:
            home = _home()
            base = memo.get(None)
            # 目录、环境和完整导出表都相同时才复用，避免每段重复筛选同一批变量名。
            inputs = windows, home, seg.cwd, tuple(way["assigned"].items()), way["loaded"]
            if base is not None and base[0] == data and base[1] == inputs:
                # 只读调用方先核对环境，解释器需要改写时再复制。
                if readonly:
                    yield from base[2]
                else:
                    for template in base[2]:
                        yield template.copy()
                continue
            snapshot = data.copy()
            current = _decoded_environment(snapshot)
            ways = [_windows_env(current, home)]
        else:
            current = os.environ
            ways = [_windows_env()]
        given = {name: value for name, value in way["assigned"].items() if _NAME.fullmatch(name)}
        given.setdefault("PWD", seg.cwd)                           # 引擎环境里的 PWD 是引擎自己的
        if not windows:
            plain = _Env(current)
            plain.fold = False
            ways.append(plain)
        for env in ways:
            for name, value in given.items():
                env.put(name, _HOLE if value is None else str(value))
            env.open = way["loaded"]
        if data is not None and snapshot == data:
            # 每次核对当前环境和导出的所有名字。可写调用方拿到独立副本。
            memo[None] = snapshot, inputs, ways if readonly else [env.copy() for env in ways]
        yield from ways


class _Removals:
    """cmd 和 PowerShell 共用的：在哪个目录、有哪些变量，和挑出来的删除、复制、移动命令 out。"""

    def __init__(self, cwd, env, windows, out, budget, depth=0, around=None):
        self.cwd, self.env, self.windows, self.out, self.budget, self.depth = cwd and cwd.replace("\\", "/"), env, windows, out, budget, depth
        self.around = around or _Around(host=windows)
        self.deeper = False
        self.setup()

    def setup(self):
        pass

    def start(self, code):
        """永不抛错。套得太深、太长走不完的，里面又有删除命令：当作删一个算不出来的地方，要人看一眼。"""
        try:
            if self.depth > _MAX_DEPTH:
                raise OverflowError
            self.run(code)
        except Exception:  # noqa: BLE001
            # 纯 ASCII 文本不包含任何删除关键字时才提前返回。非 ASCII 的大小写规则仍交给正则处理。
            if (type(code) is str and len(code) >= 256 and code.isascii()
                    and not any(map(code.lower().__contains__, _DELETE_PARTS))):
                return self
            if _DELETES.search(code):
                self.remove([_HOLE], "rf")
        return self

    def spend(self, n):
        self.budget[0] -= n
        if self.budget[0] < 0:
            raise OverflowError

    def child(self, kind, same=False):
        """里面又起的一层外壳；same＝还是这个进程，变量和目录共用。"""
        self.deeper = True
        return kind(self.cwd, self.env if same else self.env.copy(), self.windows, self.out, self.budget, self.depth + 1, self.around)

    def outside(self, name, rest, words=None):
        """另起的 cmd 或 PowerShell。rest＝它后面原样的字；words＝已经拆好的参数。"""
        if name == "cmd":
            m = _CMD_RUNS.match(rest)
            code = m.group(1).strip() if m else ""
            self.child(_Cmd).start("".join(code[1:].rsplit('"', 1)) if code[:1] == '"' else code)
        else:
            self.child(_PowerShell).start(_ps_code(_argv(rest.replace(_SPACE, " ")) if words is None else words))

    def posix(self, words):
        """里面又起的 bash、sudo bash、wsl 这些：照 sh 的规矩拆，删东西的命令并进来。最外层那条 sh 已经看过，不用再看。
        这里设的变量进不了 WSL：写明 wsl 的按没传进去算，只写 bash 的两种都算。"""
        wsl = command_name(words[0]) == "wsl"
        words = _after_wsl(words) if wsl else words
        code = " ".join(w if wsl and not _QUOTED_IN_WSL.search(w) else shlex.quote(w) for w in words)      # wsl rm $X/*：里面的外壳还会展开
        self.spend(_POSIX_OVERHEAD + len(code))
        if not self.depth or self.around.turns >= _MAX_DEPTH:
            return
        self.deeper = True
        known = {name: value for name, value in {**self.env, **self.env.own}.items() if name not in ("PWD", "OLDPWD")}
        apart = self.env.not_in_wsl() if self.windows and not (words and _GIT_SHELL.search(words[0])) else set()
        apart = (apart | {name.upper() for name in apart} - set(self.env.own)) & set(known)      # Windows 的名字按大写又记了一份，那份也算
        for gone in [apart] if wsl or not apart else [apart, set()]:
            given = {name: "" if name in gone else value for name, value in known.items()}
            around = _Around(assigned={**given, **{"export " + name: True for name in given}}, loaded=self.env.open, host=self.around.host,
                             budget=self.around.budget, turns=self.around.turns + 1, steps=self.budget)
            self.out += [seg for seg in parse(code, self.cwd, _around=around) if seg.program in _KILLERS or seg.program == "find"]

    def full(self, text):
        """写法 → 绝对路径（正斜杠）。算不出来的那截留着记号；当前目录只知道一截的（cd "$X/build"），把那一截接在前面。"""
        if _UNKNOWN not in text and partly(self.cwd) and not re.match(r"[\\/]|[A-Za-z]:", text):
            text = self.cwd + "/" + text
        return text.replace("\\", "/") if _UNKNOWN in text else windows_path(text, self.cwd, self.windows) or text.replace("\\", "/")

    def word(self, text):
        out = make_word(self.full(text), any(c in text for c in "*?["))
        out.windows = self.windows
        return out

    def remove(self, targets, flags, source=None):
        """targets＝要删的（写法或 Word），flags＝r 连里面的一起删，f 不问就删；source＝管道喂进来的那批名字。"""
        if self.around.readonly and len(targets) > 1 and all(type(w) is str for w in targets):
            known = dict.fromkeys(targets)
            for target in known:
                known[target] = self.word(target)
            words = list(map(known.get, targets))
        else:
            words = [w if isinstance(w, Word) else self.word(w) for w in targets]
        lead = [Word("xargs")] if source is not None else []
        self.out.append(Segment(lead + [Word("rm")] + [Word("-" + f) for f in flags] + [Word("--")] + words, cwd=self.cwd, shell_cwd=self.cwd, source=source))

    def copies(self, name, args):
        """copy、xcopy、robocopy、move：/ 开头的是开关，最后一个是写到哪；没写就是当前目录。robocopy 第三个起是要挑的文件名。"""
        paths = [a for a in args if a and a[0] != "/"][:2 if name == "robocopy" else None]
        moves = {"/mov", "/move"} & {a.lower() for a in args} if name == "robocopy" else name == "move"
        self.transfer("mv" if moves else "cp", *((paths[:-1], paths[-1]) if len(paths) > 1 else (paths, ".")))

    def transfer(self, program, sources, target):
        self.out.append(Segment([Word(program), Word("--")] + [self.word(p) for p in [*sources, target]], cwd=self.cwd, shell_cwd=self.cwd))

    def enter(self, target):
        known = _UNKNOWN not in target and (self.cwd or windows_path(target, None, self.windows))      # 不知道在哪，又往相对的目录走：还是不知道
        self.cwd = self.full(target) if known else None


class _Cmd(_Removals):
    """Windows 的 cmd。先展开 %名字%，再认引号和 ^ 转义；& && || | 换行 ( ) 分段。"""

    def setup(self):
        # drives＝别的盘各自的当前目录：cd 不带 /d 换不了盘。meant＝当前目录的另一种可能（cd 说不准去没去成时），后面的相对路径两边都算，取更重的
        self.simple_lines, self.delete_args, self.loop_heads = {}, {}, {}
        self.loop_parts = {}
        self.literal_deletes = {} if self.around.readonly else None
        self.nested_loop = None
        self.drives, self.meant, self.stack, self.forced, self.skip = {}, None, [], False, ()       # skip＝已经由别的拆法管了的命令名

    def _literal_commands(self, s):
        """多行或管道中只有普通词。遇到动态语法整段交回原流程，保留每条命令原来的步数。"""
        i, work = 0, []
        prior = None
        while i < len(s):
            if prior is not None and s.startswith(prior, i):
                end = _repeat_end(s, i, prior)
                count = (end - i) // len(prior)
                steps, charge = work[-1]
                if charge:
                    work.extend([work[-1]] * count)
                else:
                    # 连续普通行只按字符数计步，越界仍停在原来的第一笔负数。
                    work[-1] = (steps * (count + 1), charge)
                i = end
                continue
            match = _CMD_LITERAL.match(s, i)
            if not match:
                return False
            name = command_name(match[1])
            op = match[2]
            prior = match.group() if op else None
            line = s[i:match.start(2)]
            charge = _literal_cmd_cost(line, name)
            if charge is None:
                return False
            steps = len(line) + 1
            if "<" in line or ">" in line:
                steps -= sum(r.end() - r.start() - 1 for r in _CMD_REDIRECT.finditer(line))
            work.append((steps, charge))
            i = match.end()
        for steps, charge in work:
            self.spend(min(steps, max(self.budget[0], 0) + 1))
            for cost in charge:
                self.spend(cost)
        if prior is not None:
            self.spend(1)
        return True

    def run(self, s, offset=0):
        # 相同表头递归时只移动下标。短字符串才可能在 loop_heads 表里，仍照原顺序查表。
        if offset and len(s) - offset <= 512:
            s, offset = s[offset:], 0
        if (self.around.readonly and self.forced and (len(s) <= 512 and s in self.loop_heads
                or self.nested_loop is not None and s.startswith(self.nested_loop[0], offset))):
            self.spend(1)
            self.loop(None, s, 0, offset)
            self.spend(1)
            return
        if offset:
            s = s[offset:]
        # 同一循环体复用字面量分词。仍按原字符数计步，重算目录、变量和嵌套外壳。
        if self.around.readonly and self.forced and s in self.simple_lines:
            self.spend(min(len(s), max(0, self.budget[0])) + 1)
            if self.literal_deletes is not None:
                hit = self.literal_deletes.get((s, self.cwd, self.meant))
                if hit is not None:
                    self.out.extend(hit)
                    return
            self.statement(s, [_Piece(*fields) for fields in self.simple_lines[s]], False)
            return
        if self.around.readonly and not self.depth and not self.forced and len(s) >= 256 and not s.strip(" \t\n;|&"):
            # 没有命令和参数，连续的 &&、|| 在 cmd 里各算一步。
            steps = len(s) - s.count("&&") - s.count("||")
            self.spend(min(steps, max(self.budget[0], 0)) + 1)
            return
        if (self.around.readonly and not self.depth and not self.forced and len(s) >= 256
                and s[0] in "<>" and not s.strip("<> \t")):
            # 整行没有文件名、引号和命令。cmd 每个连续的重定向符串连同后面的空白只算一步，另算行末。
            steps = 1 + sum(s.count(a + b) for a in " \t" for b in "<>")
            for _ in range(steps + 1):
                self.spend(1)
            return
        if (self.around.readonly and not self.depth and not self.forced and len(s) >= 256
                and s[0] in "%!" and re.fullmatch(r"[A-Za-z0-9_ \t%!]+", s)
                and not any(self.variable(s, m.start()) for m in re.finditer("[!%]", s))):
            # 所有可能改变首词的变量都不存在，且没有转义、分组、分隔符或重定向。
            self.spend(min(len(s), max(self.budget[0], 0)) + 1)
            return
        if (self.around.readonly and not self.forced and len(s) >= 256
                and (lead_word := _CMD_HEAD_WORD.match(s))):
            name = command_name(lead_word[1])
            # 新外壳只接收命令名之后的原文。纯参数没有重定向或转义，直接交付，仍逐层检查和计步。
            if name in _WIN_SHELLS and name not in self.skip and _SIMPLE_CMD.fullmatch(s):
                self.spend(min(len(s), max(self.budget[0], 0)) + 1)
                return self.outside(name, s[lead_word.end():])
            if not self.depth:
                # 外层包装程序只把原文交给 posix。sudo 等需要在 cmd 中逐词检查的命令仍走原流程。
                # 限定无变量、转义、重定向或分段的单行。单引号仍由原来的 _argv 处理。
                if (name in _WRAPPERS and name not in _CMD_LEADS and name not in self.skip and "'" in s
                        and re.fullmatch(r"[A-Za-z0-9_./:\\ '\t-]+", s)):
                    self.spend(min(len(s), max(0, self.budget[0])) + 1)
                    return self.posix(_argv(s[lead_word.start(1):], "\"'"))
                # cmd 的 cd 后面整行都是目录，分号也是目录文字。双层外壳对这行另按自己的规则拆。
                if name in _CD and name not in self.skip and _SIMPLE_CD.fullmatch(s, lead_word.end()):
                    self.spend(min(len(s), max(self.budget[0], 0)) + 1)
                    return self.change(name, s[lead_word.end():].strip())
                # 单条原生删除指令直接用 cmd 的参数规则拆。凡是遇到重定向、变量、
                # 转义、分段、分组或可能的 PowerShell 开关，都按通常方式逐词读。
                if name in _CMD_SPLIT and name not in self.skip and not _CMD_SPECIAL.search(s):
                    self.spend(min(len(s), max(self.budget[0], 0)) + 1)
                    return self.deletes(name, (), s[lead_word.end():])
                # 不会改变首词或再起命令时，普通词不会触发 cmd 里的文件操作。
                # 原始外壳、PowerShell 和规则仍各自完整检查，重定向按原规则计步。
                if ((name not in _CMD_ACTIONS or name in self.skip)
                        and (not _CMD_CONTROL.search(s) or not re.search(r"[%!^&|\n<>]", s))):
                    work = len(s) + 1
                    if "<" in s or ">" in s:
                        work -= sum(len(raw) - 1 for raw in _CMD_REDIRECT.findall(s))
                    self.spend(min(work, max(self.budget[0], 0) + 1))
                    return
                if len(s) <= 1_000_000 and self._literal_commands(s):
                    return
        simple = self.around.readonly and self.forced and len(s) <= 256 and _SIMPLE_CMD.fullmatch(s)
        line, words, text, start = [], [], None, 0                 # line＝这一段整行的字，一项一个字
        quoted, plain, depth, done, i, piped = False, None, 0, 0, 0, False      # plain＝这个词到第几个字才出现引号；None＝没有引号
        lead, deleting = "", False                                 # 这一段的第一个词；有没有出现过 rd、del：它们的参数用逗号、分号也能隔开

        def end_word():
            nonlocal text, plain, lead, deleting
            if text is not None:
                before = text if plain is None else text[:plain] + '"'
                glued = _CMD_GLUED.match(before) if not words or lead in _CMD_LEADS else None
                if glued:                                          # rd/s/q、cd..、cd/d"目录"：命令名后面可以不空格。引号在后头不碍事
                    words.append(_Piece(glued.group(), start, start + glued.end(), True))
                    words.append(_Piece(text[glued.end():], start + glued.end(), len(line), plain is None))
                else:
                    words.append(_Piece(text, start, len(line), plain is None))
                lead = words[0].text.lower()
                deleting = deleting or (glued.group() if glued else text).lower() in _CMD_SPLIT
            text = plain = None

        edge, width, prior = -1, 0, None
        if self.around.readonly and not self.depth and not self.forced:
            edge, width = _cycle(s, "&")
            # 纯粹连续进入下一层子目录，cmd 这一路只需要末尾状态。先用原逻辑
            # 解析盘符和当前目录。逐步留下的目录由主解析器的 _walk_dirs 保留。
            if (edge == 0 and "cd" not in self.skip and self.budget[0] >= len(s) + 1
                    and (cd := _FLAT_CD.fullmatch(s[:width]))):
                self.spend(len(s) + 1)
                directory = cd[1]
                self.change("cd", directory)
                remaining = len(s) // width - 1
                if self.cwd and _DRIVE.match(self.cwd) and self.cwd.endswith("/" + directory):
                    self.cwd += ("/" + directory) * remaining
                elif self.cwd:
                    for _ in range(remaining):
                        self.change("cd", directory)
                return
            if width and (s[edge - 1] == "&" and s[edge] == "&"):
                edge = -1
        while i <= len(s):
            if i == edge and i < len(s):
                if self.deeper or depth or piped or line or words or text is not None or quoted:
                    edge = -1
                else:
                    state = (self.cwd, self.meant, self.env.open, dict(self.env), dict(self.env.own),
                             dict(self.drives), tuple(self.stack))
                    if prior is not None and state == prior[0]:
                        cost = prior[1] - self.budget[0]
                        cycles = min((len(s) - i) // width, self.budget[0] // cost)
                        self.spend(cycles * cost)
                        self.out.extend(self.out[prior[2]:] * cycles)
                        i += width * cycles
                        edge = -1
                    else:
                        prior = state, self.budget[0], len(self.out)
                        edge += width
            self.spend(1)
            c = s[i:i + 1]
            if c and c in "%!" and i >= done:
                hit = self.variable(s, i)
                if hit:
                    s, done = s[:i] + hit[0] + s[hit[1]:], i + len(hit[0])
                    self.spend(len(hit[0]))
                    continue
            escaped = c == "^"
            if c and quoted and c != "\n":
                quoted = c != '"'
            elif c == '"':
                quoted = True
                if text is None:
                    text, start = "", len(line)
                plain = len(text) if plain is None else plain
            elif c == "^":
                c = s[i + 1:i + 2]                                 # 后面那个字照原样；^ 加换行是续行
                i += 1 + (c == "\n")
                if c in ("", "\n"):
                    continue
            elif c in "<>" and c:
                if text is not None and plain is None and len(text) == 1 and text.isdigit():
                    text = None                                    # 2>nul 里的 2：不是参数，整行里也去掉
                    line.pop()
                end_word()
                m = _CMD_REDIRECT.match(s, i)
                i = m.end()
                continue
            elif c == "" or c in "&|\n" or (c == ")" and depth):
                end_word()
                pipe = c == "|" and s[i + 1:i + 2] != "|"
                if simple and len(self.simple_lines) < 32:
                    self.simple_lines[s] = tuple((w.text, w.start, w.end, w.bare) for w in words)
                first = len(self.out)
                self.statement("".join(line), words, pipe or piped)
                if (simple and self.literal_deletes is not None and len(self.literal_deletes) < 32
                        and words and words[0].text.lower() in _CMD_DELETES
                        and not self.deeper and not self.depth):
                    self.literal_deletes[s, self.cwd, self.meant] = self.out[first:]
                piped, line, words, lead, deleting = pipe, [], [], "", False
                depth -= c == ")"
                i += 2 if c and c in "&|" and s[i + 1:i + 2] == c else 1
                continue
            elif c == "@" and not words and text is None:
                i += 1
                continue
            elif c == "(" and (lead in ("", "if", "else") if text is None else not words and text.lower() == "else"):       # )else( 可以不空格
                depth += 1
                words, lead, deleting, text = [], "", False, None
                i += 1
                continue
            elif c.isspace() or (c in ",;=" and (deleting or not words)) or (c in ",;" and lead in _CMD_LEADS):       # 命令名前后的 , ; = 和空格一样
                end_word()
                line.append(c)
                i += 1
                continue
            elif text is None and c in "fF" and lead in ("", "if", "else"):
                m = _CMD_FOR.match(s, i)
                if m:
                    i, line, words, lead, deleting = self.loop(m, s, depth), [], [], "", False
                    continue
            if text is None:
                text, start = "", len(line)
            if (self.around.readonly and not quoted and not escaped and i + 1 < len(s)
                    and (chunk := _CMD_CHUNK.match(s, i))):
                self.spend(min(chunk.end() - i - 1, self.budget[0] + 1))
                text += chunk.group()
                line.extend(chunk.group())
                i = chunk.end()
                continue
            if c != '"':
                text += c
            line.append(c)
            i += 1

    def variable(self, s, i):
        """s[i] 起的 %名字%、!名字! → (值, 到哪为止)。没有这个变量时原样留着，和命令行里一样，回 None。认 %X:~0,3%、%X:a=b%。"""
        m = _CMD_VAR.match(s, i)
        name = m.group(2).upper() if m else ""
        value = self.cwd and self.cwd.replace("/", "\\") if name == "CD" else self.env.look(name) if len(name) > 1 else self.env.get(name)      # %i 是 for 的变量
        if value is None:
            return None
        cut = re.fullmatch(r"~(-?\d+)(?:,(-?\d+))?", m.group(3) or "")
        if cut:
            value = value[int(cut.group(1)):]
            value = value if cut.group(2) is None else value[:int(cut.group(2))]
        elif "=" in (m.group(3) or ""):
            old, new = m.group(3).split("=", 1)
            value = re.sub((".*?" if old[:1] == "*" else "") + re.escape(old.lstrip("*")), lambda _m: new, value, flags=re.I) if old.strip("*") else value
        return value.replace(" ", _SPACE) if re.match(r"[A-Za-z]:[\\/]|[\\/]", value) else value, m.end()

    def expand(self, s):
        """整段里的 %名字% 都换成值。太长的抛 OverflowError。"""
        def put(m):
            value = (self.variable(m.group(), 0) or (m.group(),))[0]
            self.spend(len(value))
            return value
        return _CMD_VAR.sub(put, s)

    def loop(self, m, s, depth, offset=0):
        """for … %i in (名单) do 命令：名单逐个代进去。do 后面一直到行尾（或外面那层右括号）都是循环体。回循环后面的位置。"""
        if m is None:
            stop = len(s) - offset
            if stop > 512:
                # 同形循环仍按原顺序逐层进入，每个值先扣步数。偏移量指向本层正文，省去空的替换计划。
                _, width, values, _ = self.nested_loop
                after = offset + width
                forced, self.forced = self.forced, True
                many, limit = len(values) > 1, len(s) - after + 2000
                for value in values:
                    last = value is _HOLE or many and self.budget[0] < limit
                    self.spend(80)
                    self.run(s, after)
                    if last:
                        break
                self.forced = forced
                return stop
            plan = self.loop_heads.get(s)
            if plan is None:
                # 相同字面量表头连续出现。内层重新声明同名变量，不替换其中任何一项。
                _, width, values, var = self.nested_loop
                original = s[width:]
                plan = values, original, var, "", original, None
                if len(s) <= 512 and len(self.loop_heads) < 32:
                    self.loop_heads[s] = plan
        else:
            end = _cmd_close(s, m.end())
            do = _CMD_DO.match(s, end + 1)
            if not do:
                return end + 1
            stop = _cmd_close(s, do.end()) if depth else len(s)
            # 重复进入无变量、无开关的同一段循环时，复用拆开的名字和替换位置。
            key = s[m.start():stop] if stop - m.start() <= 512 and not m.group(1) and not m.group(2) else None
            plan = self.loop_heads.get(key)
        if plan is None:
            kinds, where, names = m.group(1).lower(), self.expand(m.group(2) or ".").strip('"'), self.expand(s[m.end():end])
            if "/f" in kinds:
                values = self.printed(names.strip())
            elif "/l" in kinds:
                values = ["1"]
            else:
                if not re.search(r'[,;="]', names):
                    values = names.split()
                else:
                    values = [v.strip('"') for v in re.findall(r'"[^"]*"|[^\s,;=]+', names)]
                values = [where + "\\" + v for v in values] if "/r" in kinds else values
            original, var = s[do.end():stop], m.group(3)
            again = re.search(r"%%?" + var + r"\s+in\s*\(", original)
            body, after = (original[:again.start()], original[again.start():]) if again else (original, "")
            rx = re.compile(r"%([A-Za-z_][\w()]*)%|%%?(?:~([A-Za-z]*))?" + var)
            if key is not None and len(self.loop_heads) < 32 and not _CMD_VAR.search(s[m.end():end]):
                self.loop_heads[key] = values, original, var, body, after, rx
            if (self.around.readonly and not depth and not m.start() and not kinds and not m[2]
                    and after and "%" not in body and do.end() <= 256 and not _CMD_VAR.search(s[m.end():end])
                    and original.startswith(s[:do.end()])):
                self.nested_loop = s[:2 * do.end()], do.end(), values, var
        else:
            values, original, var, body, after, rx = plan
        forced, self.forced = self.forced, True                    # 循环里一个一个删，del 不会停下来问
        last = None
        literal = (self.literal_deletes is not None and not self.depth and not self.deeper
                   and not after and len(original) < 256 and not _CMD_VAR.search(original))
        many, limit = len(values) > 1, len(original) - offset + 2000
        for value in values:
            if many and self.budget[0] < limit:
                value = _HOLE                                      # 名单太长：剩下的合在一起，当算不出来的再走一遍
            self.spend(80)
            if last is not None and value == last[0]:
                self.spend(min(last[1], self.budget[0]) + 1)
                self.out.extend(last[2])
            else:
                # 只有字面名单、没有环境变量或下一级循环时，替换结果才完全由这三个字符串决定。
                # 仅复用代入后的文本。每次仍由 run 在当下的目录、环境和步数下处理。
                cache_key = (original, var, value) if literal and len(value) <= 256 else None
                part = self.loop_parts.get(cache_key) if cache_key is not None else None
                if part is None:
                    part = rx.sub(lambda g: self.pick(g, value, var), body) if "%" in body else body
                    if cache_key is not None and len(self.loop_parts) < 64 and len(part) <= 256:
                        self.loop_parts[cache_key] = part
                self.run(original if part is body else part + after)
                last = None
                if literal and not self.deeper and (hit := self.literal_deletes.get((part, self.cwd, self.meant))):
                    last = value, len(part), hit
            if value is _HOLE:
                break
        self.forced = forced
        return stop

    def pick(self, g, value, var):
        """循环体里的一处 %i：%~nxi 只要名字，%~dpi 是它所在的目录。"""
        if g.group(1):                                             # %TEMP% 这种是变量，不是 %T
            return g.group() if g.group(1).upper() in self.env or g.group(1)[:1] != var else value + g.group()[2:]
        kind = (g.group(2) or "").lower()
        if "p" in kind:
            return value if "n" in kind else value + "\\.."
        return re.split(r"[\\/]", value)[-1] if "n" in kind else value

    def printed(self, source):
        """for /f 读的那条命令打印出哪些名字：只认 dir。dir /b 只有名字，加了 /s 才带路径。"""
        if source[:1] == '"':
            return [source.strip('"')]
        m = re.match(r"['`]\s*dir\b(.*)['`]$", source, re.I | re.S)
        if not m:
            return [_HOLE]
        words = _argv(m.group(1).replace("\\", "/"))
        flags, out = " ".join(w.lower() for w in words if _CMD_SWITCHES.fullmatch(w)), []
        for w in [w for w in words if not _CMD_SWITCHES.fullmatch(w) and not re.match(r"[\d*]?[<>]", w)] or ["*"]:
            w = w if any(c in w for c in "*?") else w + "/*"
            out.append(w if "/s" in flags else w.rsplit("/", 1)[-1])
        return out

    def statement(self, line, words, piped):
        for w in words:
            w.text = w.text.replace(_SPACE, " ")
        if not words:
            return
        if re.fullmatch(r"[A-Za-z]:", words[0].text):              # D:：换到那个盘
            if self.cwd:
                self.drives[self.cwd[:2].lower()] = self.cwd
            self.cwd = self.drives.get(words[0].text.lower(), words[0].text + "/")
            return
        names = [command_name(words[0].text)]
        if names[0] in _CMD_LEADS:
            names.extend(command_name(w.text) for w in words[1:])
        tails = None
        for k, name in enumerate(names):
            if name in self.skip or (name in ("echo", "rem") and command_name(words[k - 1].text) not in _CMD_ASKS):       # call echo rd …：后面只是文字
                return
            if name in _WIN_SHELLS:
                return self.outside(name, line[words[k].end:])
            if name in _SHELLS or name in _WRAPPERS or name == "wsl":
                # 嵌套外壳必须真的拆，wsl 有自己的拆词规则。只有词边界完全吻合才复用长度。
                if tails is None:
                    tails = _quoted_tail_sizes(line) if not self.depth and len(names) > 1 else {}
                tail = tails.get(words[k].start)
                if name != "wsl" and tail and tail[0] == words[k].text:
                    self.spend(_POSIX_OVERHEAD + tail[1])
                else:
                    self.posix(_argv(line[words[k].start:].replace(_SPACE, " "), "\"'"))
            if name in _PS_REMOVES and (name in ("remove-item", "ri") or any(w.bare and _PS_FLAG.match(w.text) for w in words[k + 1:])):
                return self.child(_PowerShell, True).start(line[words[k].start:].replace(_SPACE, " "))
            if name in _CMD_DELETES:
                return self.deletes(name, words[k + 1:], line[words[k].end:])
            if name in _COPIES:                                    # 不在这里返回：if exist copy rd …，后面可能还有要看的
                here = self.cwd
                for self.cwd in {here, self.meant or here}:
                    self.copies(name, [w.text for w in words[k + 1:]])
                self.cwd = here
            if name == "set":
                return self.assign(line[words[k].end:].strip())
            if name in _CD and not piped:                          # cd 后面整行都是目录，带空格也不用加引号
                rest = line[words[k].end:]
                return self.change(name, rest.strip(), rest[:1] not in tuple('",;='), bool(_CMD_APART & set(names[:k])))

    def assign(self, rest):
        """set 后面的内容。回赋的是哪个名字。"""
        asks = re.match(r"/p\b\s*", rest, re.I)
        rest = rest[asks.end():] if asks else rest
        name, eq, value = (rest[1:].rsplit('"', 1)[0] if rest[:1] == '"' else rest).partition("=")
        if name.strip() and eq:
            self.env.put(name.strip(), _HOLE if asks else value)
        return name.strip() if eq else ""

    def change(self, name, target, sure=True, apart=False):
        """cd"目录"、cd,目录 cmd 认不认说不准（sure＝False），start cd 目录 换不换得了也说不准（apart）：去了和没去两边都算。"""
        switch = _CMD_CD_DRIVE.match(target)
        target = (target[switch.end():] if switch else target.lstrip(",;=")).replace(_SPACE, " ").replace('"', "").strip()
        if name == "popd":
            self.cwd = self.stack.pop() if self.stack else self.cwd
        elif target:                                               # 光一个 cd 是打印当前目录
            here, self.meant = self.cwd, None
            if name == "pushd":
                self.stack.append(here)
            self.enter(target)
            if here and self.cwd and _DRIVE.match(here) and _DRIVE.match(self.cwd) and here[0].lower() != self.cwd[0].lower() and not switch and name != "pushd":
                self.drives[self.cwd[:2].lower()] = self.cwd
                sure = False
            if not sure:
                self.meant, self.cwd = self.cwd, here
            elif apart:
                self.meant = here

    def deletes(self, name, words, rest):
        """rest＝命令名后面原样的字：rd、del 是自己拆参数的，不按空格分好的词算。"""
        letters, targets = "f" if self.forced else "", []
        if name == "rm":                                           # Git for Windows 带的那个，开关照 Unix 的写法
            for w in words:
                if w.text.startswith("-"):
                    letters += {"--recursive": "r", "--force": "f"}.get(w.text, "" if w.text.startswith("--") else w.text.lower())
                else:
                    targets += [w.text] if w.text else []
        elif (rest, self.forced) in self.delete_args:
            letters, targets = self.delete_args[rest, self.forced]
        else:
            parsed = {}
            pieces = [letters]
            for raw in _cmd_delete_words(rest):
                hit = parsed.get(raw)
                if hit is None:
                    head = _CMD_HEAD.match(raw)
                    switches, arg = (head.group(), raw[head.end():]) if head else ("", raw)
                    tail = _CMD_TAIL.fullmatch(arg)
                    switches, arg = (switches + tail.group(2), tail.group(1)) if tail else (switches, arg)
                    hit = ("".join(re.findall(r"/([a-z])", switches, re.I)).lower(),
                           arg.replace('"', "").replace(_SPACE, " "))
                    if len(parsed) < 32:
                        parsed[raw] = hit
                pieces.append(hit[0])
                if hit[1]:
                    targets.append(hit[1])
            letters = "".join(pieces)
            # 开关与原文相关，路径与当前目录相关。每一圈仍在下面重算目标路径。
            if len(self.delete_args) < 32 and len(rest) <= 256:
                self.delete_args[rest, self.forced] = letters, tuple(targets)
        if name in ("rd", "rmdir"):
            flags = "r" if "s" in letters else None                # 不带 /s 只能删空目录
        elif name == "rm":
            flags = "".join(f for f in "rf" if f in letters)
        else:
            flags = ("r" if "s" in letters else "") + ("f" if set("sqf") & set(letters) else "")
        if targets and flags is not None:
            here = self.cwd
            for self.cwd in {here, self.meant or here}:
                self.remove(targets, flags)
            self.cwd = here


class _PowerShell(_Removals):
    """PowerShell 的一段代码。认引号、反引号、变量、( ) $( ) @( ) { }、管道、foreach，和拼路径、列目录那几个常用命令。"""

    def setup(self):
        home = _home()
        self.vars = {"home": _items([home]), "null": _items([]), "true": _items(["True"]), "false": _items(["False"])}
        # changed＝赋过不止一次、或改过其中一项的变量；sourced＝跑过 . 脚本：带进来哪些变量不知道
        self.stack, self.later, self.changed, self.sourced = [], set(), set(), False
        self.blocks = {} if self.around.readonly else None

    def run(self, code):
        self.s, self.i = code, 0
        self.number_list = None
        # 赋值、调用、参数声明和 foreach 里的 in。非 ASCII 仍用正则的不区分大小写匹配。
        if "=" in code or "(" in code or not code.isascii() or "in" in code.lower():
            sets = [n.lower() for n in _PS_SETS.findall(code)]
            self.changed |= {n.lower() for n in _PS_CHANGES.findall(code)} | {n for n, times in Counter(sets).items() if times > 1}
            self.later |= {n.lower() for n in _PS_COMES_LATER.findall(code)}
            self.later |= {n.lower() for m in _PS_PARAMS.finditer(code) for n in re.findall(r"\$(\w+)", m.group(1) or m.group(2) or "")}
        while self.i < len(self.s):
            self.block("")

    def at(self, n=1):
        return self.s[self.i:self.i + n]

    def blank(self, lines=False):
        """跳过空白、续行的反引号、注释；lines＝换行和分号也跳过。"""
        # 两种表达式都用 + 连续吃完一整段，后面已没有可匹配的空白。
        if m := (_PS_SPACE_LINES if lines else _PS_SPACE).match(self.s, self.i):
            self.i = m.end()

    def block(self, close):
        """一串语句，到 close 为止；回它们输出的东西。"""
        self.spend(20)
        out = _items([])
        width, prior = 0, None
        if not close and not self.depth and self.around.readonly and self.i == 0:
            edge, width = _cycle(self.s, ";")
            if edge or self.s[0].isspace():
                width = 0
        while True:
            self.blank(True)
            c = self.at()
            if not c:
                return out
            if width and self.i % width == 0:
                state = _ps_state(self)
                if out or out.part or state is None:
                    width = 0
                elif prior and state == prior[0] and self.i - prior[1] == width:
                    cost = prior[2] - self.budget[0]
                    segments = self.out[prior[3]:]
                    count = (len(self.s) - self.i) // width
                    if (self.budget[0] >= cost * count and not any(
                            seg.source or seg.box or any(w.listed for w in seg.words) for seg in segments)):
                        self.spend(count * cost)
                        self.out.extend(segments * count)
                        self.i = len(self.s)
                        return out
                    width = 0
                else:
                    prior = state, self.i, self.budget[0], len(self.out)
            if c in ")}":
                self.i += 1
                if c == close:
                    return out
                continue
            got = self.pipeline()
            if self.at(2) in ("&&", "||"):
                self.i += 2
            if got:
                out = _items(out + got, out.part or got.part)
            else:
                out.part = out.part or got.part

    def pipeline(self):
        m = _PS_SET.match(self.s, self.i)
        if m:
            self.i = m.end()
            name, value = m.group(1) or m.group(2), self.pipeline()
            if name[:4].lower() == "env:":
                self.env.put(name[4:], " ".join(value))
            else:
                name = name.rsplit(":", 1)[-1].lower()
                self.vars[name] = _items((self.vars.get(name, []) if m.group(3) else []) + value, value.part)
                self.vars[name].table = value.table
            return _items([])
        got = self.command(None)
        while self.at() == "|" and self.at(2) != "||":
            self.i += 1
            self.blank(True)
            got = self.command(got)
        return got

    def command(self, fed):
        """管道里的一节。fed＝上一节输出的东西；None＝它是第一节。"""
        each = _PS_FOREACH.match(self.s, self.i) if fed is None else None
        if each:
            start = self.i = each.end()
            saved = self.number_list
            if saved and self.budget[0] >= saved[2] and self.s.startswith(saved[0], start):
                self.spend(saved[2])
                self.i, values = start + len(saved[0]), saved[1]
            else:
                before = self.budget[0]
                values = self.block(")")
                # 只复用本次脚本中上一条纯数字名单和初次解析的实际开销。每个值仍分别进入循环。
                if (self.around.readonly and self.i - start <= 256
                        and re.fullmatch(r"[ \t]*[0-9]+(?:[ \t]*,[ \t]*[0-9]+)*[ \t]*\)", self.s[start:self.i])):
                    self.number_list = self.s[start:self.i], values, before - self.budget[0]
            self.blank(True)
            return self.each(each.group(1).lower(), values)
        args, called, result = [], False, None
        while True:
            self.blank()
            self.spend(3)
            c = self.at()
            if not c or c in ";|\n)}" or self.at(2) == "&&":
                break
            if c == "&" or (c == "." and not args and self.s[self.i + 1:self.i + 2].isspace()):       # & "程序"、. 脚本；写在末尾的 & 是放到后台
                if c == ".":
                    self.sourced = self.env.open = True
                self.i += 1
                if args:
                    break
                called = True
            elif c == "{":
                name = args[0][0][0].lower() if args and args[0][0] else ""
                result = _items((result or []) + self.script(name, fed), bool(fed and fed.part) or name in _PS_WHERE)
                self.blank()
                if self.at() == "\n" and _PS_NEXT.match(self.s, self.i):
                    self.blank(True)
            elif m := _PS_REDIRECT.match(self.s, self.i):
                self.i = m.end()
                self.blank()
                if "&" not in m.group():
                    self.value()
            else:
                start = self.i
                value = self.value(not args and not called)
                args.append((value, self.s[start:self.i]))
        return self.evaluate(args, fed, called, result)

    def script(self, name, fed):
        """{ … }：交给 ForEach-Object 的按每一项走一遍，交给 Where-Object 的只是条件，别的当场走一遍。"""
        if name in _PS_EACH and fed is not None:
            return self.each("_", fed)
        self.i += 1
        if name not in _PS_WHERE:
            return self.block("}")
        kept, self.out = self.out, []
        self.block("}")
        self.out = kept
        return _items(fed or [_HOLE], True)

    def each(self, name, values):
        if self.at() != "{":
            return _items([_HOLE])
        start, out = self.i + 1, _items([])
        old = self.vars.get(name)
        values = [_items([v], values.part) for v in values] or [_items([_HOLE])]
        for k, value in enumerate(values):
            if k and self.budget[0] < 4000:
                value, values[k + 1:] = _items([_HOLE]), []        # 名单太长：剩下的合在一起，当算不出来的再走一遍
            self.i, self.vars[name] = start, value
            # 同一循环体在不同组合里又碰到同一个值。只在状态不变且预算充足时复用拆词。
            # 预算只剩 4000 步时，下面的循环可能要提前收尾，仍逐个处理。
            state = _ps_state(self) if self.blocks is not None and self.budget[0] > 4000 else None
            if state is None:
                got = self.block("}")
            else:
                key = start, name, tuple(value), value.part
                saved = self.blocks.get(key)
                if saved and saved[0] == state and self.budget[0] - saved[1] >= 4000:
                    self.spend(saved[1])
                    self.i = saved[2]
                    self.out.extend(saved[3])
                    got = None
                else:
                    before, offset = self.budget[0], len(self.out)
                    got = self.block("}")
                    if (len(self.blocks) < 64 and not got and not got.part and len(self.out) - offset <= 64
                            and self.budget[0] >= 4000 and state == _ps_state(self)
                            and not any(s.box or s.source or any(w.listed for w in s.words) for s in self.out[offset:])):
                        self.blocks[key] = state, before - self.budget[0], self.i, self.out[offset:]
            if got:
                out = _items(out + got, values[0].part)
            else:
                out.part = values[0].part
        if old is not None:
            self.vars[name] = old
        return out

    # —— 一个值 ——
    def value(self, leads=False):
        """从当前位置读一个参数：连着写的几截拼在一起，逗号隔开的是几个。leads＝在一条语句的开头，$HOME+"\\x" 的加号是拼接。"""
        if (literal := _PS_BARE.match(self.s, self.i)) and not _PS_COMMA.match(self.s, literal.end()):
            self.spend(3)
            self.i = literal.end()
            if self.i < len(self.s):
                self.spend(3)
            return _items([literal.group()])
        got, start = [""], self.i
        leads = leads and self.at() in ("'", '"', "$", "(")
        part = False

        def add(more):
            nonlocal got, part
            part = part or getattr(more, "part", False)
            if got == [""]:
                got = list(more)
            elif len(got) == 1 or len(more) == 1:
                got = [a + b for a in got for b in more] or [""]
            else:
                got = [_HOLE]

        while self.i < len(self.s):
            self.spend(3)
            c = self.at()
            if c.isspace() or c in ";|){}" or self.at(2) == "&&" or (c == "(" and self.i > start):
                break
            if c == "+" and leads:
                self.i += 1
                self.blank()
            elif c == "`":
                add([self.s[self.i + 1:self.i + 2]])
                self.i += 2
            elif c == "'":
                m = _PS_SINGLE.match(self.s, self.i)
                self.i = m.end()
                add([m.group(1).replace("''", "'")])
            elif c == '"':
                add(self.string())
            elif self.at(2) == "@{" and self.i == start:
                return self.table()
            elif c == "$" or (c == "@" and self.s[self.i + 1:self.i + 2] == "(") or c == "(":
                add(self.members(self.dollar() if c == "$" else self.group()))
            elif c == "[" and self.i == start and _PS_TYPE.match(self.s, self.i):
                m = _PS_TYPE.match(self.s, self.i)
                self.i = m.end()
                if not m.group(2):                                 # [string]"…"：只是换个类型
                    start = self.i
                    self.blank()
                    continue
                args = self.group() if self.at() == "(" else None
                add(self.members(self.static(m.group(1).lower().rsplit(".", 1)[-1], m.group(2), args)))
            elif c == ",":
                self.i += 1
                self.blank(True)
                rest = self.value()
                return _items(got + rest, part)
            else:
                m = _PS_PART.match(self.s, self.i)
                self.i = m.end()
                add([m.group()])
        self.i += self.i == start
        m = _PS_COMMA.match(self.s, self.i)           # 'a' , 'b'
        if m and got != [""]:
            self.i = m.end()
            return _items(got + self.value(), part)
        return _items(got, part)

    def group(self):
        """( … )、@( … )、$( … )：里面的先算。"""
        self.i = self.s.index("(", self.i) + 1
        return self.block(")")

    def table(self):
        """@{ 名字 = 值; … }：值照样算，记下来给 @名字 用。里面有看不懂的写法就不当数。"""
        self.i += 2
        out, table = _items([_HOLE]), {}
        self.blank(True)
        while m := _PS_KEY.match(self.s, self.i):
            self.i = m.end()
            table[m.group(2).lower()] = self.pipeline()
            self.blank(True)
        if self.at() == "}":
            self.i, out.table = self.i + 1, table
        else:
            self.block("}")
        return out

    def dollar(self):
        if self.at(2) == "$(":
            return self.group()
        m = _PS_NAME.match(self.s, self.i)
        if not m:
            self.i += 1
            return _items(["$"])
        self.i = m.end()
        return self.lookup(m.group(1) or m.group(2) or m.group(3) or "")

    def lookup(self, name):
        """变量的值。哪儿都没赋过值的是空的："$没设过\\*" 就是盘根。"""
        if name[:4].lower() == "env:":                             # 环境变量在 macOS / Linux 上分大小写，别的变量哪儿都不分
            return _items([self.env.look(name[4:]) or ""])
        name = name.rsplit(":", 1)[-1].lower()
        if name in self.changed and getattr(self.vars.get(name), "table", None) is not None:       # @{…} 后来又改过：里面现在是什么说不准
            return _items([_HOLE])
        if name == "pwd":
            return _items([self.cwd or _HOLE])
        if name == "psitem":
            name = "_"
        if name in self.vars:
            self.spend(sum(map(len, self.vars[name])))             # $x = "$x$x" 会反复翻倍
            return self.vars[name]
        return _items([_HOLE] if self.sourced or name in self.later or name in ("_", "args", "input", "matches") else [""])

    def string(self):
        """双引号里的：变量和 $( ) 照样展开；反引号转义，"" 是一个双引号。"""
        out = ""
        self.i += 1
        while self.i < len(self.s):
            self.spend(3)
            c = self.at()
            if c == '"':
                self.i += 1
                if self.at() != '"':
                    break
                out += '"'
                self.i += 1
            elif c == "`":
                out += self.s[self.i + 1:self.i + 2]
                self.i += 2
            elif c == "$":
                got = self.dollar()
                out += got[0] if len(got) == 1 else _HOLE if got else ""
            else:
                m = _PS_STRING.match(self.s, self.i)
                out += m.group()
                self.i = m.end()
        return _items([out])

    def members(self, got):
        """值后面跟着的 .FullName、.Delete($true)、[0]。"""
        while m := _PS_MEMBER.match(self.s, self.i):
            name, self.i = (m.group(1) or "").lower(), m.end()
            args = self.block(")") if m.group(2) else None
            if got.table is not None and args is None:             # @{ 名字 = 值 } 里写明的
                got = got.table.get(name or m.group().strip("[]'\"").lower(), _items([_HOLE]))
            elif name in ("name", "basename", "pschildname"):
                got = _items([re.split(r"[\\/]", v)[-1] for v in got], got.part)
            elif name in ("parent", "directory", "directoryname", "psparentpath"):
                got = _items([v + "\\.." for v in got], got.part)
            elif name == "delete" and args is not None:
                self.erase(got, "rf")
                got = _items([])
            elif name and name not in ("fullname", "path", "providerpath", "definition", "tostring", "trim", "trimend", "value"):
                got = _items([_HOLE])
        return got

    def static(self, kind, member, args):
        """[类型]::成员(…) 里跟路径有关的几个。"""
        member, given = member.lower(), args or [""]
        if args is None:
            return _items([(self.cwd or _HOLE) if member == "currentdirectory" else member])
        if member == "getfolderpath" and given[0].lower() in _PS_FOLDERS:
            return _items([(_home() + "\\" + _PS_FOLDERS[given[0].lower()]).rstrip("\\")])
        if member == "getenvironmentvariable":
            return _items([self.env.look(given[0]) or ""])
        if member == "gettemppath":
            return _items([self.env.get("TEMP") or self.env.get("TMPDIR") or "/tmp"])
        if member == "combine":
            return _items(["\\".join(given)])
        if member == "delete" and kind == "directory":
            self.erase(given[:1], "rf" if len(given) > 1 else "")
            return _items([])
        return _items([_HOLE])

    # —— 一条命令 ——
    def bind(self, args):
        """参数 → (按位置给的，每个是一组, {开关: 值})。开关写全名、写开头几个字母、-名字:值 都认。"""
        pos, opt, k = [], {}, 0
        while k < len(args):
            value, raw = args[k]
            m, splat = re.match(r"--?([A-Za-z]+)(:?)", raw), _PS_SPLAT.fullmatch(raw)
            k += 1
            if splat:
                self.splat(splat.group(1).lower(), pos, opt)
            elif not m:
                pos.append(value)
            elif re.fullmatch(r"r[rf]|fr", m.group(1), re.I):       # rm -rf：macOS / Linux 上跑的是系统自己的 rm
                opt["recurse"], opt["force"] = ["True"], ["True"]
            else:
                name = _ps_option(m.group(1))
                if m.group(2):
                    given = value[0].split(":", 1)[1:] if value else []
                    given = given if given != [""] or k >= len(args) else args[k][0]
                    opt[name] = [given[0]] + list(value[1:]) if given else ["True"]
                elif name in _PS_TAKES and k < len(args):
                    opt[name] = opt.get(name, []) + list(args[k][0])
                    k += 1
                else:
                    opt[name] = ["True"]
        return pos, opt

    def splat(self, name, pos, opt):
        """@名字：参数写在别处的一个变量里。写在眼前的 @{…}、@(…) 照着认；看不出的，当作带着 -Recurse -Force，路径也说不清（unseen）。"""
        given = _items([_HOLE]) if name in self.changed else self.vars.get(name, _items([_HOLE]))
        if given.table is not None:
            opt.update((_ps_option(key), list(value)) for key, value in given.table.items() if value and not (_ps_option(key) in _PS_SWITCHES and value == ["False"]))
            return
        opt["recurse"], opt["force"] = ["True"], ["True"]
        if any(_UNKNOWN in one for one in given):
            opt["unseen"] = ["True"]
        else:
            pos.append(given)

    def evaluate(self, args, fed, called, result):
        if not args:
            return result if result is not None else _items([])
        value, raw = args[0]
        if not called and raw[:1] in "'\"$(@[0123456789":          # 不是命令，是一个值；"a" + "b" 拼起来
            if len(args) == 1:
                return value
            rest = args[2::2]
            if all(r == "+" for _v, r in args[1::2]) and all(len(v) == 1 for v, _r in [args[0]] + rest):
                return _items([value[0] + "".join(v[0] for v, _r in rest)])
            return _items([_HOLE])
        name = command_name(value[0]) if value else ""
        pos, opt = self.bind(args[1:])
        named = opt.get("path") or opt.get("literalpath") or opt.get("lp") or opt.get("pspath")
        if "unseen" in opt and not named and not pos and fed is None:
            pos = [_items([_HOLE])]
        if name in _PS_REMOVES:
            self.removes([v for given in pos for v in given] + (named or []), opt, fed)
            return _items([])
        paths, more = (named, pos) if named else (pos[0] if pos else [], pos[1:])
        more = [v for given in more for v in given]
        if name in _PS_COPIES:          # copy、move 在这里是别名，不能再按 cmd 的写法算一遍
            if opt.get("whatif", [""])[0].lower() != "true":
                self.transfer(_PS_COPIES[name], [self.home(p) for p in paths or fed or []], self.home((opt.get("destination") or more or ["."])[0]))
        elif name in _COPIES:
            self.copies(name, paths + more)
        if name in _PS_CD:
            if name[:4] == "push":
                self.stack.append(self.cwd)
            paths = more if paths[:1] in (["/d"], ["/D"]) else paths          # cd /d 目录：cmd 的写法
            self.enter(self.home(paths[0]) if paths else _home())
            return _items([])
        if name in ("pop-location", "popd"):
            self.cwd = self.stack.pop() if self.stack else self.cwd
            return _items([])
        if name in _WIN_SHELLS:
            words = [v for given, _r in args[1:] for v in given]
            self.outside(name, " ".join('"%s"' % w if re.search(r"\s", w) else w for w in words), words)
            return _items([_HOLE])
        if name in _SHELLS or name in _WRAPPERS or name == "wsl":
            self.posix([value[0]] + [v for given, _r in args[1:] for v in given])
            return _items([_HOLE])
        if name in ("start-process", "saps", "start") and (paths or "filepath" in opt):
            words = opt.get("argumentlist") or opt.get("args") or more
            target = command_name((opt.get("filepath") or paths)[0])
            if target in _WIN_SHELLS:
                self.outside(target, " ".join(words), _argv(" ".join(words)))
            return _items([])
        if name in ("invoke-expression", "iex"):
            for code in paths or fed or []:
                self.child(_PowerShell, True).start(code)
            return _items([_HOLE])
        if name in _PS_LISTS:
            return self.lists(paths or [self.cwd or "."], more[:1] + opt.get("filter", []) + opt.get("include", []))
        if name in _PS_SAME and paths:
            return _items([self.full(self.home(p)) for p in paths])
        if name == "join-path" and paths:
            tail = "\\".join(more + opt.get("childpath", []) + opt.get("additionalchildpath", []))
            return _items([p + "\\" + tail for p in paths])
        if name == "split-path" and paths:
            return _items([re.split(r"[\\/]", p)[-1] if "leaf" in opt else _HOLE if _UNKNOWN in p else p + "\\.." for p in paths])
        if name in ("get-location", "gl", "pwd"):
            return _items([self.cwd or _HOLE])
        if fed is not None and name in _PS_PASSES:
            return _items(fed, fed.part or bool({"first", "last", "skip"} & set(opt)))
        if fed is not None and name in _PS_WHERE:
            return _items(fed, True)
        if name in ("write-output", "echo"):
            return _items(paths + more)
        return result if result is not None else _items([] if name in ("write-host", "out-null", "param") else [_HOLE])

    def home(self, text):
        """开头的 ~ 是主目录（加不加引号都一样）；FileSystem:: 前缀去掉。"""
        text = re.sub(r"^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::", "", text, flags=re.I)
        return _home() + text[1:] if re.match(r"~(?:[\\/]|$)", text) else text

    def lists(self, where, patterns):
        """Get-ChildItem 列出来的东西：没筛就是「目录\\*」，筛过就是「目录\\*.log」。"""
        out = []
        for p in [self.full(self.home(p)) for p in where]:
            folder, _slash, last = p.rpartition("/")
            wild = any(c in last for c in "*?")
            out += [p] if wild and not patterns else [(folder if wild else p) + "/" + one for one in patterns or ["*"]]
        return _items(out)

    def removes(self, paths, opt, fed):
        letters = "".join(re.findall(r"/([a-z])", " ".join(filter(_CMD_SWITCHES.fullmatch, paths)), re.I)).lower()      # 在 PowerShell 里写了 rd /s /q
        paths = [p for p in paths if not _CMD_SWITCHES.fullmatch(p)]
        flags = ("r" if "recurse" in opt or "s" in letters else "") + ("f" if "force" in opt or letters else "")
        if opt.get("whatif", [""])[0].lower() == "true":           # -WhatIf:$x 里的 $x 算不出来的，当真的会删
            return
        patterns = opt.get("filter", []) + opt.get("include", [])
        if patterns:                                               # 只删对得上的那些
            paths = [re.sub(r"[\\/][^\\/]*[*?][^\\/]*$", "", p) + "/" + one for p in paths for one in patterns]
        if paths or fed is None:
            self.erase(paths, flags)
        elif patterns:
            self.erase([p + "/" + one for p in fed for one in patterns], flags)
        elif fed:
            self.erase(fed, flags, fed.part)

    def erase(self, paths, flags, part=False):
        paths = [self.home(p) for p in paths if p]
        paths = [p for p in paths if not re.match(r"[A-Za-z][\w.]+:", p)]         # Env:、HKCU:、Function: 不是文件
        if part:
            self.remove([], flags, Names([self.word(p) for p in paths], 1, self.cwd))
        elif paths:
            self.remove(paths, flags)


def _removals(cmd, cwd, readonly=False):
    """最外层是 Windows 的 cmd 时，这条命令删了哪些东西。整条就是 PowerShell 写法的，也按 PowerShell 走一遍。"""
    out, budget = [], [_MAX_STEPS + 8 * len(cmd)]
    around = _Around(host=True, readonly=readonly)
    outer = _Cmd(cwd, _windows_env(), True, out, budget, around=around)
    # 只有不区分 Unicode 大小写的歧义不存在时，才预筛需要全行查找的分支。
    lower = cmd.lower() if type(cmd) is str and len(cmd) >= 256 and cmd.isascii() else None
    prefix_only = (lower is not None and "$_" not in lower and "-object" not in lower and "remove-item" not in lower
                   and (";" not in lower or not any(map(lower.__contains__, ("ri", "-rec", "-fo")))))
    whole = (_PS_PREFIX if prefix_only else _LOOKS_PS).match(cmd)
    outer.skip = ("remove-item", "ri") * bool(whole) + ("rm",) * bool(_LOOKS_SH.search(cmd))
    outer.start(cmd)
    if whole:
        try:
            cmd = outer.expand(cmd)
        except OverflowError:
            pass                                                   # 换不完的照原样看；步数也用完了，里面有删除命令的会要人确认
        _PowerShell(cwd, _windows_env(), True, out, budget, around=around).start(cmd)
    return out


_PS_SIMPLE = re.compile(r"([\w-]+)(?:[ \t]+[-\w:\\/$.*?@]+)*[ \t]*")


def _removals_inside(seg, around, memo=None):
    """外层是 sh，这一段起的是 pwsh 或 cmd（Git Bash、WSL 里常见）：看它里面删了什么。"""
    out, words = [], [w.marked or w.text for w in seg.args]
    program = seg.program
    windows = around.host or program == "cmd" or seg.words[seg.at].text.lower().endswith(".exe") or bool(_DRIVE.match(seg.cwd or ""))
    # sh 反复传入完全相同的单个 PowerShell 文件操作。只缓存当前解析中的词和路径写法。
    # 环境、所在目录、参数或外壳不同、共享步数或带有容器时，各自解析。
    key = None
    if memo is not None and not seg.box and program != "cmd" and around.steps is None and len(words) <= 24:
        candidate = seg.cwd, windows, program, tuple(words)
        if memo.get("script") == candidate or ((match := _PS_SIMPLE.fullmatch(_ps_code(words)))
                                               and command_name(match[1]) in _PS_REMOVES):
            key = memo["script"] = candidate
    limit = _MAX_STEPS + 8 * sum(map(len, words))
    for env in _envs_inside(seg, windows, memo if key is not None else None, readonly=True):
        budget = around.steps or [limit]
        if key is not None:
            scope = key, env.fold, env.open
            saved = memo.get(scope)
            if (saved and saved[0] == env and saved[0].own == env.own and saved[1] <= budget[0]):
                # 已核对预算足够且不与外层共享，不必另建一次命令解释器。
                budget[0] -= saved[1]
                out.extend(saved[2])
                continue
            # 缓存未命中，解释器使用自己的环境副本，模板保持不变。
            env = env.copy()
        shell = _Cmd(seg.cwd, env, windows, out, budget, around=around)
        before, offset = budget[0], len(out)
        shell.outside(program, " ".join(words), words)
        if key is not None and budget[0] >= 0 and len(memo) < 32 and not any(
                s.source or s.box or any(w.listed for w in s.words) for s in out[offset:]):
            memo[scope] = env, before - budget[0], out[offset:]
    for one in out:
        one.box = seg.box
    return out


def parse(command, cwd=None, windows=None, _around=None, _depth=0, *, _readonly=False, _lines=None):
    """整条命令 → [Segment]（含 sh -c、$(…)、<<EOF、find -exec 里套着的）。cwd＝从哪个目录开始跑，不知道就不给。永不抛错。
    windows＝最外层是不是 Windows 的 cmd，缺省按这台电脑；里层一律按 sh 拆。"""
    cmd = command if isinstance(command, str) else ""
    cmd = cmd if _around else _PLACEHOLDERS.sub("\ufffd", cmd)      # 占位字符只许我们自己放
    windows = os.name == "nt" if windows is None else windows
    around = _around or _Around(windows=windows, host=windows)
    parser = _Parser(cmd, cwd, around, _readonly, _lines)
    try:
        parser.run()
    except Exception:  # noqa: BLE001 拆不动就只交出已拆的，正则底线照旧在
        pass
    segments = parser.segments
    if parser.windows and not around.old and not around.other:
        segments += _removals(cmd, cwd, _readonly)
    elif not parser.windows:
        if _readonly and len(segments) > 1:
            shells = [seg for seg in segments if seg.program in _WIN_SHELLS]
            if shells:
                memo = {}
                segments.extend(one for seg in shells for one in _removals_inside(seg, around, memo))
        else:
            segments += [one for seg in segments if seg.program in _WIN_SHELLS for one in _removals_inside(seg, around)]
    if _depth < _MAX_DEPTH:
        literal = parser._literal_list
        shared = None
        # 里层外壳都按 sh 拆，子层继续使用本次命令的纯词表；不复用最外层的 Windows 词表。
        child_lines = _lines if _lines is not None else ({} if _readonly and len(parser.nested) > 1 else None)
        plain = {} if len(parser.nested) > 3 else None
        syntax = {} if plain is not None else None
        loop_words = None
        for entry in parser.nested:
            if isinstance(entry, Segment):
                segments.append(entry)
                continue
            inner, here, inherited = entry
            # 内层外壳展开为空时没有词、目录变动或预算消耗。外层调用仍保留。
            if _readonly and type(inner) is str and not inner and not inherited.windows:
                continue
            # 程序、原始参数和目录都相同、上下文也没有引入额外输入，直接重建这一段。
            # 不合并重复段，后续每段的权限、路径和执行风险仍需独立检查。
            if (literal and inner == literal.text and type(here) is type(literal.cwd) and here == literal.cwd
                    and not inherited.windows
                    and not inherited.fed and not inherited.fetched and not inherited.marks and inherited.items is None
                    and inherited.box is None):
                if shared is None:
                    shared = literal.segment()
                segments.append(shared)
                if not _readonly:
                    shared = None
            elif plain is not None and (key := _literal_key(inner, inherited, syntax, _environment_has)) is not None:
                # 只读分析时，同目录的普通词可共用原段。公开接口为每段重建独立对象。
                if key in plain:
                    if "$" in inner:
                        _spliced(key[1], "", inherited.budget)
                    fields, prior = plain[key]
                    if _readonly and (here is None or type(here) is str) and type(here) is type(prior.cwd) and here == prior.cwd:
                        segments.append(prior)
                    else:
                        words = [Word(*values) for values in fields]
                        segments.append(Segment(words, cwd=here, shell_cwd=here, _head=_Head(words)))
                    continue
                repeat, splice = inherited.budget
                parts = parse(inner, here, _around=inherited, _depth=_depth + 1, _readonly=_readonly, _lines=child_lines)
                segments.extend(parts)
                if (len(plain) < 16 and inherited.budget == [repeat, splice - len(key[1])] and (fields := _literal_fields(parts))):
                    plain[key] = fields, parts[0]
            else:
                key = _closed_loop(inner, here, inherited, loop_words and loop_words[0]) if _readonly and plain is not None else None
                if key is not None and loop_words and key == loop_words[0]:
                    segments.extend(loop_words[1])
                    continue
                parts = parse(inner, here, _around=inherited, _depth=_depth + 1, _readonly=_readonly, _lines=child_lines)
                segments.extend(parts)
                if key is not None and tuple(inherited.budget) == key[-1] and _plain_loops(parts):
                    loop_words = key, parts
    if parser.windows and not around.other and (parser.unsure or _mentioned(parser.cmd.env.own, cmd)):      # 变量传没传进 bash、cd 换没换成，说不准的两种都算，取更重的
        parser = None
        for seg in segments:
            seg.envs = None                        # 头一遍的变量表用完了，先放掉：命令很长时，两遍加起来太占内存
        segments.extend(parse(cmd, cwd, _around=_Around(windows=True, host=True, old=around.old, other=True), _readonly=_readonly))
    if _OLD_BASH and _around is None and ("<<" in cmd or "${" in cmd):       # 两种拆法都算，取更重的
        segments.extend(parse(cmd, cwd, _around=_Around(windows=around.windows, host=around.host, old=True)))
    return segments


def words_of(command, cwd=None):
    """命令里出现的所有词（含重定向的来源和目标）；给「命令点名了哪些文件」用。"""
    out = []
    for seg in parse(command, cwd):
        out.extend(w.text for w in seg.words + seg.writes + seg.reads if w.text)
    return out


# 没加引号的连接符：type .env&ver、cat .env|head、cat .env>out.txt 里文件名后面紧跟着它们
_GLUE = re.compile(r"[;&|<>()`{}\r\n]+")


def split_glued(token):
    return [t for t in _GLUE.split(token) if t]
