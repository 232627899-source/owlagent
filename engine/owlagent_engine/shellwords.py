# -*- coding: utf-8 -*-
"""shellscan 的词、命令段和程序名解析。

仅描述词与参数的写法。目录切换、外壳嵌套和展开预算仍由 shellscan 处理。
"""
import os
import re
from dataclasses import dataclass, field

from .pathfold import fold


_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_BLANKS = re.compile(r"[ \t\n]+")
# 花括号展开要区分「写在引号里的」和「shell 会展开的」：没加引号的先换成前三个占位字符。最后一个夹着算不出来的部分
_OPEN, _COMMA, _CLOSE, _UNKNOWN = "\ue000", "\ue001", "\ue002", "\ue003"
_PLACEHOLDERS = re.compile("[\ue000-\ue004]")
_NOT_SURE = _UNKNOWN + "${?}" + _UNKNOWN      # unset 之后又读过 .env 的变量，它的值：接进 bash -c "…" 里再拆一遍，也还是算不出来（见 _handed_in）


@dataclass
class Word:
    text: str
    opaque: bool = False   # 含有算不出来的部分（命令替换、运行时才知道的变量）
    glob: bool = False     # 含没加引号的 * ? [
    raw: str = ""          # 命令里原样的写法（Windows 的 D:\a\b 拆开后反斜杠会丢，要靠它认）
    marked: str = ""       # 和 text 一样，只是算不出来的部分前后各有一个 _UNKNOWN
    listed: "Names | None" = None   # 它是哪条命令列出来的一批名字：$(find …)、find … | while read d 里的 $d
    windows: bool = False  # cmd、PowerShell 里写的 Windows 路径：盘根下的系统目录是 Windows、Users 这几个，不是 bin、lib
    whole: str = ""        # 没加引号的变量带空白、被拆开了：没拆时整个是什么（记在最后一截上）。两种都要判，取更重的

    @property
    def edges(self):
        """算不出来的部分 (前面写死的字, 后面写死的字)；全都算得出来时整个词算前面。"""
        first, last = self.marked.find(_UNKNOWN), self.marked.rfind(_UNKNOWN)
        if first < 0:
            return ("", "") if self.opaque else (self.text, "")
        return self.marked[:first], self.marked[last + 1:]

    @property
    def handed(self):
        """交给里层外壳再拆一遍的内容。"""
        return _handed_in(self.marked or self.text)


def _handed_in(marked):
    """外层展开好、交给里层外壳的内容。_NOT_SURE 的记号留着：里层就算给它加了单引号（bash -c "rm -rf '$D'/*"），也不会当成写死的字。"""
    if _UNKNOWN not in marked:
        return marked
    return _NOT_SURE.join(part.replace(_UNKNOWN, "") for part in marked.split(_NOT_SURE))


def make_word(marked, glob=False, raw="", listed=None, whole=""):
    return Word(marked.replace(_UNKNOWN, ""), _UNKNOWN in marked, glob, raw, marked, listed, whole=whole)


def unknown_word(text="", listed=None, before="", after=""):
    """一个算不出来的词；before、after 是它前后写死的字。"""
    return make_word(before + _UNKNOWN + text + _UNKNOWN + after, listed=listed)


@dataclass
class Names:
    """一条命令打印出来的一批名字。words＝它们所在的位置（没筛过时就是这些东西本身）。"""
    words: list
    narrowed: int          # 0 没筛过；1 被 grep、head 之类挑过一部分；2 按名字或时间筛过
    cwd: str | None
    files: bool = True     # find 打印的一定是路径；ls、echo 的输出被别的程序改写后就认不出了
    verdict: str | None = None  # cmdrules 记下的判断：整个删掉会怎样


class _Value(str):
    """变量此刻的值。glob＝里面的 * ? 是通配；listed 同 Word；items＝数组的每一项。"""
    glob, listed, items = False, None, None


def _value(text, glob=False, listed=None, items=None):
    out = _Value(text)
    out.glob, out.listed, out.items = glob, listed, items
    return out


# 包在别的命令外面跑的程序：真正要看的是它后面那个。
_WRAPPERS = {"sudo", "doas", "env", "nohup", "exec", "command", "builtin", "time", "nice", "ionice", "stdbuf", "setsid", "caffeinate",
             "timeout", "xargs", "parallel", "arch", "setarch", "linux32", "linux64", "watch", "chroot", "busybox", "toybox", "flock", "strace",
             "winpty"}
# 它们各自「后面还跟着一个值」的开关：(短开关的字母, 要整个对上的写法)。arch 的 -arm64 是一个词，不能拆成字母看。
_VALUE_FLAGS = {
    "sudo": ("ugCpDRrtThU", "--user --group --close-from --prompt --chdir --chroot --role --type --command-timeout --host --other-user"),
    "doas": ("uC", ""), "env": ("uCSP", "--unset --chdir --split-string"), "exec": ("a", ""), "time": ("of", "--format --output"),
    "nice": ("n", "--adjustment"), "ionice": ("cnpPu", "--class --classdata --pid"), "caffeinate": ("tw", ""),
    "stdbuf": ("ioe", "--input --output --error"), "timeout": ("ks", "--kill-after --signal"),
    "xargs": ("EIJLnPRSsad", "--max-args --max-procs --max-lines --max-chars --delimiter --arg-file --process-slot-var"),
    "parallel": ("jaICdLnNPSs", "--jobs --arg-file --max-args --max-procs --delay --timeout --joblog --retries --results --colsep --sshlogin --wd --workdir"),
    "arch": ("", "-arch -d -e"), "watch": ("nq", "--interval --equexit"), "chroot": ("ugG", "--userspec --groups"),
    "flock": ("wE", "--wait --timeout --conflict-exit-code"), "strace": ("eopsuabEIOPSXU", ""),
}
# 「换到哪个目录再跑后面的命令」的开关：(短开关的字母, 长写法)
_CHDIR = {"env": ("C", ("--chdir",)), "sudo": ("D", ("--chdir",)), "parallel": ("", ("--wd", "--workdir"))}
# 开关之后、真正的命令之前，还有一个自己的参数：timeout 的时长、chroot 的新根目录、flock 的锁文件、setarch 的架构名
_ANY = re.compile("")
_OPERAND = {"timeout": _ANY, "chroot": _ANY, "flock": _ANY,
            "setarch": re.compile(r"(?:i\d86|x86_64|linux(?:32|64)|aarch64|arm|ppc|powerpc|s390|mips|ia64|sparc|alpha|parisc|riscv|loong|uname26)", re.I)}
_SAME_SHELL = {"command", "builtin", "time"}  # 这几个包在外面时，cd 和赋值仍在当前外壳里生效
_FEEDS = {"xargs", "parallel"}                # 把标准输入变成后面那条命令的参数
_RESERVED = {"then", "do", "else", "elif", "if", "while", "until", "!", "coproc"}  # 后面跟着的才是命令
_FIND_RUNS = {"-exec", "-execdir", "-ok", "-okdir"}
_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\+?=")
_DECLARES = {"", "export", "declare", "typeset", "local", "readonly"}  # 后面跟的 X=值 都是赋值
_CD = {"cd", "chdir", "pushd", "popd"}
# sudo、doas 缺省把环境变量清掉再跑后面的命令，只留这几个（各系统自带的 sudoers 里写明保留的，和它自己重新给值的）。
# 有的电脑在 sudoers 里改成了不清（!env_reset、env_keep），所以清和不清都要算，见 _Parser.exported
_SUDO = {"sudo", "doas"}
_SUDO_KEEPS = re.compile(r"HOME|PWD|OLDPWD|PATH|MAIL|SHELL|TERM|USER|USERNAME|LOGNAME|HOSTNAME|TZ|LANG|LANGUAGE|LC_\w+|DISPLAY|XAUTHORITY|XAUTHORIZATION|KRB5CCNAME|XDG_CURRENT_DESKTOP|"
                         r"SSH_AUTH_SOCK|EDITOR|VISUAL|PS1|PS2|COLORS|COLORTERM|COLORFGBG|LS_?COLORS|LINES|COLUMNS|BLOCKSIZE|CHARSET|__CF_USER_TEXT_ENCODING|SUDO_\w+")
_LOADERS = {"dotenv", "dotenvx", "direnv"}     # 读进 .env 再跑后面的命令
_CLOSERS = {"done", "fi", "esac"}
_READS_NAMES = {"read", "getopts", "mapfile", "readarray"}  # 值从外面读进来的
# 外壳自己会给值的变量：命令里没赋过、引擎环境里也没有，不等于是空的
_SHELL_OWN = frozenset("RANDOM SRANDOM SECONDS LINENO UID EUID PPID BASHPID BASHOPTS SHELLOPTS HOSTNAME HOSTTYPE OSTYPE MACHTYPE BASH BASH_SOURCE BASH_VERSION "
                       "BASH_VERSINFO FUNCNAME SHLVL REPLY OPTARG OPTIND PIPESTATUS MAPFILE GROUPS DIRSTACK EPOCHSECONDS EPOCHREALTIME ZSH_NAME".split())
# macOS 上另装的 GNU 工具名字前面多个 g：grm 就是 rm，gfind 就是 find
_GNU = frozenset("rm mv cp ln dd find xargs env nice nohup timeout stdbuf time chroot chmod chown chgrp install tee touch truncate mkdir rmdir "
                 "unlink shred sed tar awk cat head tail".split())
# 后面的命令跑在容器或别的电脑里的程序，和引出那条命令的动作
_BOXES = {**dict.fromkeys(("docker", "podman", "nerdctl", "docker-compose", "podman-compose", "kubectl", "oc"), ("exec", "run")), "ssh": ()}
# 输出的是下载来的（2）或解码出来的（1）内容
_FETCHERS = {"curl": 2, "wget": 2, "iwr": 2, "invoke-webrequest": 2, "invoke-restmethod": 2,
             "base64": 1, "openssl": 1, "xxd": 1, "certutil": 1, "iconv": 1}


def base_name(text):
    if "/" not in text and "\\" not in text:
        return text
    return text.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]


def command_name(text):
    """程序名，按「系统会把它当成哪个程序」统一：macOS 的磁盘不分大小写，SUDO 跑的就是 sudo；Windows 的 bash.exe 就是 bash。"""
    base = base_name(text)
    name = base.casefold() if type(base) is str and base.isascii() else fold(base)
    name = name[:-4] if name.endswith(".exe") else name
    return name[1:] if name[:1] == "g" and name[1:] in _GNU else name


def _same_long(flag, full):
    """长开关可以只写开头几个字母（--chd 就是 --chdir）。"""
    return flag == full or (flag.startswith("--") and len(flag) > 4 and full.startswith(flag))


def _value_letter(flag, letters):
    """短开关簇里第一个要带值的字母在第几个字；没有回 0。"""
    for k in range(1, len(flag)):
        if flag[k] in letters:
            return k
    return 0


def _takes_next(wrapper, flag):
    """包装程序的这个开关，后面那个词是不是它的值（sudo -u 用户、timeout -k 5）。值粘在一起写的（-uroot）不算。"""
    letters, exact = _VALUE_FLAGS.get(wrapper, ("", ""))
    if any(_same_long(flag, x) for x in exact.split()):
        return True
    if flag.startswith("--"):
        return False
    return _value_letter(flag, letters) == len(flag) - 1


def _chdir_at(wrapper, flag, i):
    """这个开关是「换目录」时，目录写在 (第几个词, 从第几个字起)；不是回 None。"""
    letter, names = _CHDIR.get(wrapper, ("", ()))
    if flag.startswith("--"):
        name, eq, _dir = flag.partition("=")
        return ((i, len(name) + 1) if eq else (i + 1, 0)) if any(_same_long(name, x) for x in names) else None
    k = _value_letter(flag, _VALUE_FLAGS.get(wrapper, ("", ""))[0])
    if not letter or not k or flag[k] != letter:
        return None
    return (i, k + 1) if flag[k + 1:] else (i + 1, 0)


class _Head:
    """认一段命令「真正在跑的是哪个程序」：跳过 X=值、sudo / env 这类包一层的和它们的开关。
    边收词边往前走、不回头，词再多也只看一遍。"""
    __slots__ = ("i", "at", "wrapper", "operand", "wrappers", "dirs", "text", "program")

    def __init__(self, words=()):
        self.i, self.at, self.wrapper, self.operand, self.wrappers, self.dirs = 0, -1, "", None, set(), []
        self.text = self.program = ""
        if words:
            self.feed(words)

    def feed(self, words):
        while self.at < 0 and self.i < len(words):
            text = words[self.i].text
            if "=" in text and _ASSIGN.match(text):
                self.i += 1
            elif self.wrapper and text.startswith("-") and len(text) > 1:
                where = _chdir_at(self.wrapper, text, self.i)
                if where:
                    self.dirs.append(where)
                self.i += 2 if _takes_next(self.wrapper, text) else 1
            elif self.operand is not None and self.operand.match(text):
                self.operand = None
                self.i += 1
            elif text in _RESERVED and self.wrapper in ("", "time"):
                self.i += 1
            elif (name := self.wrapper if self.wrapper and text == self.wrapper else command_name(text)) in _WRAPPERS:
                self.wrapper, self.operand = name, _OPERAND.get(name)
                self.wrappers.add(name)
                self.i += 1
            else:
                self.at = self.i
                self.text, self.program = text, name
        return self


def _kept_by_sudo(words):
    """这些词里有 sudo、doas 时，它让哪些变量传给后面的命令：回一批名字（写在它后面的 X=值、--preserve-env= 点名的）。
    没有 sudo，或者写了 -E 全都传，回 None。"""
    kept = None
    for word in words:
        text = word.text
        if command_name(text) in _SUDO:
            kept = set()
        elif kept is None:
            continue
        elif _ASSIGN.match(text):
            kept.add(_NAME.match(text).group())
        elif text.startswith("--preserve-env="):
            kept.update(text.partition("=")[2].split(","))
        elif text == "--preserve-env" or (re.match(r"-\w", text) and "E" in text[:_value_letter(text, _VALUE_FLAGS["sudo"][0]) or None]):
            kept = None
    return kept


def _loads_more(words, cleared=False):
    """这些词里有没有另外读进变量来的：dotenv 命令、env $(cat .env) 命令。cleared＝sudo 前面读进来的不算（被它清掉了）。"""
    loads, env = False, False
    # 每个 sudo 都会重置保留名单，最终只由最后一个决定。不用从每个 sudo 起把后面整段再扫一遍。
    cleared = cleared and _kept_by_sudo(words) is not None
    for word in words:
        name = command_name(word.text)
        env = env or name == "env"
        loads = loads or name in _LOADERS or (env and word.opaque and not _ASSIGN.match(word.text))
        if cleared and name in _SUDO:
            loads = False
    return loads


def _without(given, names, inherited=()):
    """里层拿不到这些名字时，它手里的变量。引擎环境里有的要写明是空，不然里层会去取引擎的。"""
    left = dict(given)
    for name in names:
        left.pop(name, None)
        left["export " + name] = False
        if name in inherited or name in os.environ:
            left[name] = ""
    return left


def program_index(words):
    return _Head(words).at


def program_of(words):
    return _Head(words).program


@dataclass
class Segment:
    words: list = field(default_factory=list)
    writes: list = field(default_factory=list)  # 重定向写到哪（> >> &> >|）
    reads: list = field(default_factory=list)   # 重定向从哪读（<）
    cwd: str | None = None                      # 这一段在哪个目录里跑；None＝算不出来，夹着 _UNKNOWN 的＝只知道一截（见 partly）
    shell_cwd: str | None = None                # 外壳自己在哪个目录：通配和重定向按它算，env -C 换不了它
    piped: bool = False                         # 前面有 |：输入来自上一段
    inside: bool = False                        # find -exec 里的命令，不是单独的一段
    source: "Names | None" = None               # 管道上游列出来的那批名字
    fed: bool = False                           # 标准输入来自管道（连同「curl … | (cd x; bash)」这种隔着一层括号的）
    fetched: int = 0                            # 管道上游的内容：2 下载来的，1 解码出来的，0 都不是
    box: "Segment | None" = None                # 套在哪条 docker exec / kubectl exec / ssh 里
    away: str | None = None                     # cmdrules 记下的判断：是不是不在这台电脑上跑
    called: bool = False                        # 跑的是命令里自己定义的函数，不是同名的程序
    envs: list | None = None                    # 这一段是外壳时，它拿得到的变量；前面有 sudo 的是两份，都要判（见 _Parser.exported）
    _head: _Head = field(default_factory=_Head, repr=False)

    @property
    def at(self):
        """真正的程序是第几个词；没有回 -1。"""
        head = self._head
        return head.at if head.at >= 0 else head.feed(self.words).at

    @property
    def program(self):
        """这一段真正在跑的程序名：跳过 FOO=bar 前缀与 sudo / env / nohup 这类包一层的。"""
        head = self._head
        if head.at < 0 and head.feed(self.words).at < 0:
            return ""
        # 同一段会被多个规则反复读取。只复用认程序名时已经折叠过的结果，词被改写后仍要重算。
        text = self.words[head.at].text
        return head.program if text == head.text else command_name(text)

    @property
    def args(self):
        at = self.at
        return self.words[at + 1:] if at >= 0 else []

    @property
    def wrappers(self):
        """程序名前面包着哪几层（sudo、env…）；整段只有 sudo 也算。"""
        head = self._head
        return head.wrappers if head.at >= 0 else head.feed(self.words).wrappers

    @property
    def dirs(self):
        """env -C、sudo -D 要换去的目录，按先后。"""
        out = []
        for i, k in self._head.feed(self.words).dirs:
            if i < len(self.words):
                w = self.words[i]
                out.append(Word(os.path.expanduser(w.text[k:]), w.opaque, w.glob) if k else w)
        return out


def operands(words):
    """去掉开关之后的参数；单独的 -- 之后全算参数。"""
    out, literal = [], False
    for w in words:
        if not literal and w.text == "--":
            literal = True
        elif literal or not (w.text.startswith("-") and len(w.text) > 1):
            out.append(w)
    return out
