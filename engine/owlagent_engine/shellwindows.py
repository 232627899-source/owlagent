"""cmd 与 PowerShell 的分词、参数匹配和状态快照。解析器负责推进游标和扣减步数。"""
import re
import shlex
from dataclasses import dataclass

from .shellsyntax import (
    _CMD_ARG, _CMD_DELETES, _CMD_GLUED, _CMD_LEADS, _COPIES, _HOLE, _POSIX_OVERHEAD, _SHELLS, _WIN_SHELLS,
)
from .shellwords import _CD, _WRAPPERS, command_name


@dataclass
class _Piece:
    text: str
    start: int           # 在整行里从哪到哪（整行＝变量展开过、^ 去掉了、引号还留着）
    end: int
    bare: bool           # 没加引号


_CMD_REDIRECT = re.compile(r"[<>]+\s*(?:&\d|\"[^\"]*\"|[^\s&|<>()\"]*)")
_CMD_HEAD_WORD = re.compile(r"[ \t]*([a-zA-Z_$][\w$-]*|\{[\w-]+|\$\([\w.-]+\)|(?!(?i:else)\()[A-Za-z_]\w*\(\))(?=[ \t=;,])")
_CMD_SPECIAL = re.compile(r'[%!^&|<>()\r\n-]')
_CMD_CONTROL = re.compile(r'[%!^"&|\n]')

_CMD_CHUNK = re.compile(r"[\w./:\\-]{2,}")
_SIMPLE_CMD = re.compile(r"[\w./:\\ \t-]+")
_SIMPLE_CD = re.compile(r"[ \t][\w./:;\\ \t-]*")
_CMD_LITERAL = re.compile(r"[ \t]*([A-Za-z_][\w-]*)(?:[ \t]+[<>]*[\w./:\\=-]+)*[ \t]*(\n|[&|]|\Z)")


def _literal_cmd_cost(line, name):
    """只在最外层使用。普通命令无状态；传给 sh 的词仍按原文转义计步，带状态的交回逐字分析。"""
    if name not in _CMD_ACTIONS:
        return ()
    if name not in _SHELLS and name not in _WRAPPERS or "<" in line or ">" in line:
        return None
    words = line.split()
    if name not in _CMD_LEADS:
        widths = {w: len(shlex.quote(w)) for w in set(words)}
        return (_POSIX_OVERHEAD + sum(map(widths.get, words)) + len(words) - 1,)
    # sudo 等会从每个包装词起重新交付其后的全部词。遇到原生动作或粘连开关仍交回完整分析。
    costs, sizes, total = [], {}, 0
    for word in reversed(words):
        if word not in sizes:
            base = command_name(word)
            if (base in ("echo", "rem") or _CMD_GLUED.match(word)
                    or base in _CMD_ACTIONS and base not in _SHELLS and base not in _WRAPPERS):
                return None
            sizes[word] = len(shlex.quote(word)), base in _SHELLS or base in _WRAPPERS
        width, wrapper = sizes[word]
        total += width + bool(total)
        if wrapper:
            costs.append(_POSIX_OVERHEAD + total)
    return costs[::-1]


def _cmd_delete_words(rest):
    """按 cmd 的删除命令拆参数。成对的空引号留在原词内，供后面识别开关和目标。"""
    # 没有逗号、分号或等号，且每串引号的个数都是偶数时，_CMD_ARG 只在空白处分词。
    if "," not in rest and ";" not in rest and "=" not in rest and '"' not in rest.replace('""', ""):
        return rest.split()
    return _CMD_ARG.findall(rest)


def _cmd_close(s, i):
    """从 s[i]（左括号之后）找配对的右括号；引号里的不算。找不到＝到末尾。"""
    # 普通名单直接定位右括号；引号、转义和嵌套仍由下面逐字配对。
    if len(s) - i >= 256:
        end = s.find(")", i)
        if end < 0:
            return len(s)
        if s.find("(", i, end) < 0 and s.find('"', i, end) < 0 and s.find("^", i, end) < 0:
            return end
    depth, quoted = 1, False
    while i < len(s):
        c = s[i]
        if c == '"':
            quoted = not quoted
        elif c == "^" and not quoted:
            i += 1
        elif c in "()" and not quoted:
            depth += 1 if c == "(" else -1
            if not depth:
                return i
        i += 1
    return len(s)


# PowerShell 命令的开关：不带值的、带一个值的。可以只写开头几个字母，有歧义时按先出现的算
_PS_SWITCHES = "recurse force whatif confirm directory file hidden name leaf parent passthru verbose debug resolve".split()
_PS_TAKES = ("path literalpath lp pspath filter include exclude childpath additionalchildpath destination itemtype value erroraction ea warningaction wa informationaction "
             "infa errorvariable ev outvariable ov first last skip property expandproperty credential stream depth attributes argumentlist args filepath verb stackname").split()
_PS_REMOVES = {"remove-item", "ri", "rm", "rmdir", "rd", "del", "erase"}
# CMD 的 for 必须含 %，而 _CMD_CONTROL 已将含 % 的文本交回完整解析。
_CMD_ACTIONS = (_CMD_LEADS | _WIN_SHELLS | _SHELLS | _WRAPPERS | _PS_REMOVES
                | _CMD_DELETES | _COPIES | _CD | {"wsl", "set"})
_PS_COPIES = {**dict.fromkeys(("copy-item", "copy", "cp", "cpi"), "cp"), **dict.fromkeys(("move-item", "move", "mv", "mi"), "mv")}
_PS_FLAG = re.compile(r"-(?:rec?\w*|fo\w*|pa\w*|lit\w*)$", re.I)      # -Recurse、-Force：rd、del 带着它们就是 PowerShell 的写法
_PS_LISTS = {"get-childitem", "gci", "ls", "dir"}
_PS_SAME = {"get-item", "gi", "resolve-path", "rvpa", "convert-path", "cvpa", "new-item", "ni"}     # 结果就是给的那个路径
_PS_CD = {"set-location", "sl", "cd", "chdir", "push-location", "pushd"}
_PS_EACH = {"foreach-object", "%", "foreach"}
_PS_WHERE = {"where-object", "where", "?"}
_PS_PASSES = {"sort-object", "sort", "tee-object", "tee", "select-object", "select", "get-unique"}
_PS_FOLDERS = {"desktop": "Desktop", "desktopdirectory": "Desktop", "mydocuments": "Documents", "personal": "Documents", "mypictures": "Pictures", "mymusic": "Music",
               "myvideos": "Videos", "userprofile": "", "applicationdata": "AppData\\Roaming", "localapplicationdata": "AppData\\Local"}
_PS_NAME = re.compile(r"\$(?:\{([^}]*)\}|((?:(?:env|global|script|local|private|using):)?\w+)|([$?^]))", re.I)
_PS_SET = re.compile(r"(?:\[[\w.\[\]]+\]\s*)?\$(?:\{([^}]*)\}|((?:(?:env|global|script|local|private):)?\w+))\s*(\+?)=(?!=)\s*", re.I)
_PS_FOREACH = re.compile(r"foreach\s*(?:-parallel\s*)?\(\s*\$(\w+)\s+in\b", re.I)
_PS_TYPE = re.compile(r"\[([\w.+]+)(?:\[\])?\](?:::(\w+))?")
_PS_REDIRECT = re.compile(r"[\d*]?>>?(?:&\d)?")
_PS_COMES_LATER = re.compile(r"\$\{?(\w+)\}?\s*(?:[-+*/]?=(?!=)|in\b)", re.I)
_PS_KEY = re.compile(r"(['\"]?)([\w-]+)\1\s*=(?!=)\s*")                   # @{ 名字 = 值 } 里的一项
_PS_SPLAT = re.compile(r"@(?:\w+:)?(\w+)")
_PS_SETS = re.compile(r"\$\{?(\w+)\}?\s*=(?!=)")
_PS_CHANGES = re.compile(r"\$\{?(\w+)\}?\s*(?:\+=|(?:\.\w+|\[[^\]\n]*\])\s*(?:[-+*/]?=(?!=)|\())")      # $p += …、$p.Path = …、$p['x'] = …、$p.Add(…)
_PS_PARAMS = re.compile(r"\bparam\s*\(([^{}]*)\)|\bfunction\s+[\w-]+\s*\(([^{}]*)\)", re.I)


class _Items(list):
    """一个 PowerShell 的值：几个字符串。part＝从一批里又挑过一部分（Where-Object、Select-Object -First）。table＝它是 @{…}：{名字: 值}。"""
    part, table = False, None


def _items(values, part=False):
    out = _Items(values[:200] + [_HOLE] if len(values) > 200 else values)
    out.part = part
    return out


def _ps_option(text):
    """开关的全名。可以只写开头几个字母。"""
    short = "recurse" if text.lower() == "recursive" else text.lower()
    return short if short in _PS_TAKES else next((x for x in _PS_SWITCHES + _PS_TAKES if x.startswith(short)), short)


_PS_SPACE = re.compile(r"(?:[^\S\n]|`\r?\n|<#.*?#>|#[^\n]*)+", re.S)
_PS_SPACE_LINES = re.compile(r"(?:[;\s]|`\r?\n|<#.*?#>|#[^\n]*)+", re.S)
_PS_NEXT = re.compile(r"\s*(?:else|elseif|catch|finally)\b", re.I)
_PS_SINGLE = re.compile(r"'((?:[^']|'')*)'?")
_PS_PART = re.compile(r"[^\s;|(){}`'\"$,&\[@]+|.", re.S)
_PS_COMMA = re.compile(r"\s*,\s*")
_PS_STRING = re.compile(r'[^"`$]+')
_PS_MEMBER = re.compile(r"\.(\w+)(\()?|\[[^\]\n]*\]")
_PS_BARE = re.compile(r"[\w./:\\-]+(?=[\s;|){}]|\Z)")


def _ps_state(p):
    """只复用当前外壳中不带输入和子进程的平直语句。比较变量时也检查表的内容。"""
    if p.deeper or p.stack or p.sourced or len(p.vars) > 64:
        return None
    fields = []
    for name, value in p.vars.items():
        table = None
        if value.table is not None:
            if any(v.table is not None for v in value.table.values()):
                return None
            table = [(k, tuple(v), v.part) for k, v in value.table.items()]
        fields.append((name, tuple(value), value.part, table))
    return fields, p.cwd, p.env.open, dict(p.env), dict(p.env.own), set(p.changed), set(p.later)
