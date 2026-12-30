# -*- coding: utf-8 -*-
"""macOS / Linux 命令的安全判定（给 fsafety 用；纯函数，不跑任何东西）。

分工：fsafety 里的正则是底线，一条不减；这里按拆好的词（见 shellscan）补上正则看不出来的：
  · wipes_system()   —— 会抹盘、删根、删主目录、砸系统权限的 → 灾难级，任何情况都不跑；
  · confirm_kind()   —— 改系统设置、用管理员权限、往外发数据、读本机口令、整个删掉桌面文档这类文件夹的 → 挂着步骤计划也要当场点一下。
规则不按平台分支：同一条命令在哪台电脑上判出来都一样。唯一的例外是最外层怎么拆：Windows 上最外层是 cmd，不是 sh
（windows 参数，缺省按这台电脑，见 shellscan）。cmd、PowerShell 的 rd /s、Remove-Item 到这里已经换算成 rm，copy、xcopy、robocopy、move、Copy-Item
已经换算成 cp、mv，走同一份规则。
只查看的写法（launchctl list、defaults read、systemctl status）不拦。
"""
import functools
from contextvars import ContextVar
import os
import posixpath
import re
import shlex
from fnmatch import fnmatchcase

from . import shellscan
from .pathfold import fold
from .shellscan import GLOB_TAIL as _GLOB_TAIL, Word, find_parts as _find_parts, operands as _operands, resolve as _resolve, slashes as _slashes

# ─────────────── 哪些目录整个删掉 / 整个改权限，电脑就废了 ───────────────
_WIN_DRIVE = r"^(?:[a-z]:|/(?:mnt/|cygdrive/)?c)/"        # C:/，Git Bash 里写成 /c/，WSL 里写成 /mnt/c/
_WIN_TEMP = _WIN_DRIVE + r"windows/temp"                  # 系统的临时目录：清里面的东西是日常打扫
_SYSTEM_TREE = re.compile(
    r"(?!" + _WIN_TEMP + r"(?:/|$))" + _WIN_DRIVE + r"windows(?:/|$)"
    r"|^/(?:private/)?(?:etc|usr|bin|sbin|lib|lib32|lib64|libx32|boot|root|sys|proc|dev)(?:/|$)"
    r"|^/(?:system|library)(?:/|$)"
    r"|^/(?:private/)?var(?!/(?:folders|tmp)(?:/|$)|/www/[^/])(?:/|$)", re.I)      # /var/www/站点 是放网站的，和 /srv/站点 一样
_IN_WIN_TEMP = re.compile(_WIN_TEMP + r"/", re.I)
_HOME_MAY_BE = re.compile(r"^/(?:private/)?(?:root|var)/", re.I)
# 整个目录就是要害：根、任何一级目录（/data、/opt…）、别人的主目录、挂载点
_TOP_DIRS = re.compile(
    r"^/(?:[^/]+)?$|^/private/(?:etc|var|tmp)$|^/(?:users|home|volumes|mnt|media)/[^/]+$|^/(?:run/)?media/[^/]+/[^/]+$"
    r"|^[a-z]:/?$|" + _WIN_DRIVE + r"(?:(?:users|documents and settings)(?:/[^/]+)?|program files[^/]*|progra~\d|programdata)$", re.I)
# 递归改权限 / 属主会让系统起不来的那些（/opt、/srv、/mnt/x、/usr/local 改属主是正常运维，不在内）
_PERM_DIRS = re.compile(
    r"^/(?:(?:private/)?(?:etc|usr|bin|sbin|lib|lib32|lib64|libx32|boot|root|sys|proc|dev|var)|system|library|private|home|users|applications)?$"
    r"|^/usr/(?:bin|sbin|lib|lib32|lib64|libexec|share)$|^/(?:private/)?var/(?:lib|db|log|spool)$|^/system/library$", re.I)


# 主目录下面这几个整个删掉，丢的是个人文件和各个程序的设置：系统还能用，所以不拒，但要当场点一下
_HOME_NAMES = ("library appdata onedrive desktop documents downloads pictures movies music videos .ssh .gnupg .aws .kube .config .local "
               "桌面 文档 下载 图片 视频 音乐").split()
_SOMEONES_HOME = re.compile(r"^/(?:users|home)/[^/]+$|" + _WIN_DRIVE + r"(?:users|documents and settings)/[^/]+$", re.I)
_HOME_LAYER = re.compile(r"/onedrive[^/]*(?=/[^/]+$)|(?<=/appdata)/(?:roaming|local|locallow)$", re.I)      # 桌面常被挪进 OneDrive；AppData 下面还分三个


@functools.lru_cache(maxsize=8)
def _windows_paths(*paths):
    """跟随当前环境中的绝对路径（含 UNC）。只按值缓存规范化结果，不缓存环境变量或磁盘状态。"""
    return frozenset(fold(shellscan.windows_path(p, "") or "") for p in paths
                     if re.match(r"^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])", p, re.I)) - {""}


_WINDOWS_ROOT_NAMES = ("PROGRAMDATA", "ALLUSERSPROFILE", "PROGRAMFILES", "PROGRAMFILES(X86)",
                       "PROGRAMW6432", "SYSTEMROOT", "WINDIR")
_WINDOWS_APP_NAMES = ("APPDATA", "LOCALAPPDATA")


# CPython 逐项枚举 os.environ 会解码整张表。能直接核对当前键时只看关心的名字；
# 换了映射或编码方式就在公开接口中查。只预编码固定的键，不保存环境变量的值或判断结果。
_ENCODE_KEY = shellscan._ENCODE_KEY
_ROOT_KEYS = tuple(map(_ENCODE_KEY, _WINDOWS_ROOT_NAMES)) if _ENCODE_KEY else ()
_APP_KEYS = tuple(map(_ENCODE_KEY, _WINDOWS_APP_NAMES)) if _ENCODE_KEY else ()


def _current_paths(names, keys):
    """每次检查当前环境。直接读原生表时沿用当前系统的解码方式。"""
    data = shellscan._environment_data()
    if data is not None and keys:
        if keys is _APP_KEYS:
            # 应用目录只有两项。每次取当前值，先解码再按普通字符串缓存路径拆分。
            first, second = data.get(keys[0]), data.get(keys[1])
            if not first and not second:
                return ()
            decode = shellscan._DECODE_VALUE
            return _windows_paths(decode(first) if first else "", decode(second) if second else "")
        if data.keys().isdisjoint(keys):
            return ()
        # 缺失项和空字符串都不是绝对路径。每次重新查表，仅把非空值送去解码。
        return _windows_paths(*map(shellscan._DECODE_VALUE, filter(None, map(data.get, keys))))
    env = os.environ
    return _windows_paths(*(str(env.get(name, "")) for name in names))


def _folder_name(path):
    folder, _slash, name = _HOME_LAYER.sub("", path).rpartition("/")
    name = fold(name)
    return (fold(path.rstrip("/")) if path[1:2] == ":" or path.startswith("/media/") else None,
            folder if name in _HOME_NAMES or name.startswith("onedrive") else None)


def _is_home_folder(path):
    """是不是主目录下整个的桌面、文档、下载这类文件夹。"""
    inputs = _inputs.get()
    win, folder = (inputs.folder if inputs else _folder_name)(path)
    if win is not None and win in _current_paths(_WINDOWS_APP_NAMES, _APP_KEYS):
        return True
    return folder is not None and (fold(folder) in _homes() or bool(_SOMEONES_HOME.match(folder)))


def _directory_name(path):
    p = posixpath.normpath(str(path).replace("\\", "/")) if path else ""
    if p.startswith("//"):
        p = p[1:]
    return p, fold(p), bool(_TOP_DIRS.search(p)), p[1:2] == ":" or p.startswith("/media/")


def is_critical_dir(path):
    """整个删掉就出大事的目录：根、一级目录、用户主目录、挂载点（U 盘、数据盘的根）。"""
    inputs = _inputs.get()
    p, key, top, win = (inputs.directory if inputs else _directory_name)(path)
    if top or key in (inputs.homes if inputs else _resolve_homes()):
        return True
    if win and key in _current_paths(_WINDOWS_ROOT_NAMES, _ROOT_KEYS):
        return True
    return os.name != "nt" and p.startswith("/") and os.path.ismount(p)


_inputs = ContextVar("command_path_inputs", default=None)


def _plain_place(text, glob, cwd):
    """只规整纯字符串。链接、挂载点、文件状态和判定结果不进缓存。"""
    place = _resolve(Word(text, glob=glob), cwd)
    return (place,) if place is not None else ()


def _local_syntax(fn):
    """短命令只分配实际用到的缓存，每项只按字符串、标志拆分。"""
    return functools.cached_property(lambda self: functools.lru_cache(maxsize=512)(fn))


class _PathInputs:
    """只在本次规则扫描中复用路径拆分和主目录。系统与应用目录逐次读取，不保存挂载、权限或读写判定。"""

    place = _local_syntax(_plain_place)
    directory = _local_syntax(_directory_name)
    folder = _local_syntax(_folder_name)
    system_tree = _local_syntax(_SYSTEM_TREE.search)

    @functools.cached_property
    def homes(self):
        return _resolve_homes()

    @functools.cached_property
    def mount(self):
        return functools.lru_cache(maxsize=512)(_mount_text)


def _one_command(fn):
    @functools.wraps(fn)
    def run(*args, **kwargs):
        token = _inputs.set(_PathInputs())
        try:
            return fn(*args, **kwargs)
        finally:
            _inputs.reset(token)
    return run


def _homes():
    inputs = _inputs.get()
    return inputs.homes if inputs else _resolve_homes()


def _resolve_homes():
    """当前用户的主目录，和它解开链接后的真实位置。"""
    home = _slashes(os.path.expanduser("~")).rstrip("/")
    homes = {fold(home), fold(_slashes(os.path.realpath(home)))} if home else set()
    # 域账号的个人盘不一定等于 USERPROFILE。其他候选位置只做路径比较，不探测共享盘。
    aliases = _windows_paths(os.environ.get("USERPROFILE", ""), os.environ.get("HOME", ""),
                             os.environ.get("HOMEDRIVE", "") + os.environ.get("HOMEPATH", ""),
                             os.environ.get("PUBLIC", ""))
    homes.update(p for p in aliases if p[1:2] == ":" or p.startswith("/media/"))
    return homes


def _in_system_tree(p):
    """在系统目录里。root 用户的主目录就在 /root（云服务器、容器里常见），服务账号的在 /var 下：自己主目录里的项目不算系统的。"""
    inputs = _inputs.get()
    if not (inputs.system_tree if inputs else _SYSTEM_TREE.search)(p):
        return False
    return not (_HOME_MAY_BE.match(p) and any(_HOME_MAY_BE.match(h + "/") and fold(p).startswith(h + "/") for h in _homes()))


def _wiped(word, cwd):
    for path in _places(word, cwd):
        if is_critical_dir(path) or _in_system_tree(path):
            return True
    return False


def _places(word, cwd):
    """这个词指的路径。带空白的变量没加引号会被拆开：拆开的和没拆的都算，取更重的。"""
    inputs = _inputs.get()
    if inputs and not word.opaque and not word.whole:
        return inputs.place(word.text, word.glob, cwd)
    place = _resolve(word, cwd)
    if not word.whole:
        return (place,) if place is not None else ()
    whole = _resolve(shellscan.make_word(word.whole, word.glob), cwd)
    return tuple(p for p in (place, whole) if p is not None)


def _flags(words):
    out = []
    for w in words:
        if w.text == "--":
            break
        if w.text.startswith("-") and len(w.text) > 1:
            out.append(w.text)
    return out


def _has_short(flags, letters):
    for flag in flags:
        if not flag.startswith("--"):
            for letter in letters:
                if letter in flag[1:]:
                    return True
    return False


_RM = {"rm", "srm"}
_KILLERS = shellscan._KILLERS


def _split(seg):
    """一段命令 → (程序名, 参数)。没有程序（只有重定向、只有赋值）时程序名是空串。"""
    program = seg.program
    at = seg._head.at
    return program, seg.words[at + 1:] if at >= 0 else []


def _dirs(seg, word):
    """这个词按哪些目录算：命令自己的目录；没加引号的通配由外壳先展开，外壳的目录（env -C 换不了它）也算一遍。"""
    return (seg.cwd, seg.shell_cwd) if word.glob and seg.shell_cwd != seg.cwd else (seg.cwd,)


# ─────────────── 不在这台电脑上跑的 ───────────────
_THIS_MACHINE = re.compile(r"(?:[^@]*@)?(?:localhost|127\.[\d.]+|::1|0\.0\.0\.0)$", re.I)
_SSH_VALUES = "BbcDEeFIiJLlmOopQRSWw"      # ssh 后面带一个值的开关
_DRIVE_SOURCE = re.compile(r"(?:-v|--volume=|\S*(?:source|src)=)?[\"']?([A-Za-z]:[\\/][^:,]*)")
_WINDOWS_ROOTS = re.compile(r"^[a-z]:/*(?:users/*|(?:windows|program files[^/]*)(?:/.*)?)?$", re.I)


_MOUNT_RO = re.compile(r"[:,](?:ro|readonly)(?:,|$)")


def _mount_text(text, raw, marked):
    """仅拆挂载参数。主目录展开和实际挂载点、目录检查仍逐项进行。"""
    if _MOUNT_RO.search(text):
        return "ro", ""
    drive = _DRIVE_SOURCE.match(raw.strip("\"'")) or _DRIVE_SOURCE.match(text)
    if drive:
        return "drive", _slashes(drive.group(1))
    path = (marked or text).partition(":")[0]
    if path.startswith("~"):
        return "home", path
    if path.startswith((".", "/", shellscan._UNKNOWN)):
        return "path", shellscan.make_word(path)
    return "name", path


def _mounted(word, cwd):
    """docker run -v 这台电脑的目录:容器里的目录：挂进去的是不是要害。"" 是要害；"maybe" 说不清；"yes" 不是，或只读。"""
    inputs = _inputs.get()
    kind, path = (inputs.mount if inputs else _mount_text)(word.text, word.raw, word.marked)
    if kind == "ro":
        return "yes"
    if kind == "drive":
        return "" if _WINDOWS_ROOTS.match(path) or is_critical_dir(path) else "yes"
    if kind == "name":
        return "maybe" if word.opaque and not word.marked else "yes"
    here = shellscan.make_word(os.path.expanduser(path)) if kind == "home" else path
    if here.opaque:
        return "maybe" if _unclear(here, (cwd,)) else "yes"
    return "" if _wiped(here, cwd) else "yes"


def _volume_checks(args, cwd):
    # 连续重复的挂载参数只复用词法路径。每次都重新判断挂载点和系统目录。
    found = []
    inputs = _inputs.get()
    previous = physical = None
    for word, start in shellscan.option_values(args, "v", ("--volume",)):
        if start:
            word = _part(word, word.text[start:])
        if word is not previous:
            previous, physical = word, None
            if inputs:
                kind, path = inputs.mount(word.text, word.raw, word.marked)
                if kind == "path" and not path.opaque and not path.whole:
                    paths = inputs.place(path.text, path.glob, cwd)
                    if len(paths) == 1:
                        physical = paths[0]
        if physical is not None:
            found.append("" if is_critical_dir(physical) or _in_system_tree(physical) else "yes")
        else:
            found.append(_mounted(word, cwd))
    return found


def _outside(box):
    """docker exec、kubectl exec、ssh 后面那条命令是不是真的碰不到这台电脑的文件："yes" / "maybe" / ""（碰得到，按本机从严）。"""
    if box.program == "ssh":
        texts, k = [w.text for w in box.args], 0
        while k < len(texts) and texts[k].startswith("-"):
            k += 2 if shellscan._value_letter(texts[k], _SSH_VALUES) == len(texts[k]) - 1 else 1
        return "" if k < len(texts) and _THIS_MACHINE.match(texts[k]) else "yes"
    args = box.args
    # 标志可重复；--pid 仍须与紧邻的 host 一起识别。挂载值保持逐项原序。
    seen = {w.text for w in args if w.text.startswith("--")}
    if (not seen.isdisjoint(("--privileged", "--privileged=true", "--pid=host"))
            or any(text.startswith("--device") for text in seen)):
        return ""
    if "--pid" in seen and any(
            arg.text == "host" and i and args[i - 1].text == "--pid" for i, arg in enumerate(args)):
        return ""
    mounts = "--mount" in seen or any(text.startswith("--mount=") for text in seen)
    found = _volume_checks(args, box.shell_cwd)
    for w in _option_values(args, "", ("--mount",)) if mounts else ():
        parts = (w.marked or w.text).split(",")
        if not {"ro", "readonly", "readonly=true"}.isdisjoint(parts):
            continue
        for part in parts:
            name, _eq, value = part.partition("=")
            if name in ("source", "src"):
                found.append(_mounted(shellscan.make_word(value, raw=w.raw), box.shell_cwd))
    return "" if "" in found else "maybe" if "maybe" in found else "yes"


def _away(seg):
    """这一段是不是跑在容器或别的电脑里：里面的路径跟这台电脑无关。"" 就是在本机。"""
    if seg.box is None:
        return ""
    if seg.box.away is None:
        seg.box.away = _outside(seg.box)
    return seg.box.away


# ─────────────── 整个删掉的是哪 ───────────────
def _wiped_by(seg, word):
    """这一段整个删掉这个词指的地方，算不算灾难。"""
    if word.listed and _bare(word):
        return _batch(word.listed) == "wiped"
    if _wiped(word, seg.cwd):
        return True
    return bool(word.glob and seg.shell_cwd != seg.cwd and _wiped(word, seg.shell_cwd))


def _bare(word):
    """整个词就是算不出来的那部分（顶多后面跟个 / 或 /*）。"""
    before, after = word.edges
    return word.opaque and not before and not after.strip("/*")


def _batch(names):
    """一批名字（管道喂给 xargs 的、$(find …) 列出来的）整个删掉会怎样："wiped" 灾难 / "unclear" 说不清 / "home" 桌面、文档这类 / ""。
    名字自己又是一批列出来的（D=$(find ~); echo "$D" | xargs rm -rf），往里问到底；几个里取最重的。"""
    if names is None:
        return "unclear"
    if names.verdict is None:
        worst = ""
        for w in names.words if names.narrowed < 2 else ():
            if w.listed and _bare(w):
                one = _batch(w.listed)
            else:
                one = "unclear" if _unclear(w, (names.cwd,)) else "wiped" if _wiped(w, names.cwd) else "home" if any(map(_is_home_folder, _places(w, names.cwd))) else ""
            worst = max(worst, one, key=("", "home", "unclear", "wiped").index)
            if worst == "wiped":
                break
        names.verdict = worst if not names.narrowed else "unclear" if worst in ("wiped", "unclear") else ""
    return names.verdict


def _victims(seg, args):
    """rm 这一段要删的词，xargs 喂进来的也算：写了 -I{} 就替进有 {} 的地方，没写就接在最后。"""
    words = _operands(args)
    if not seg.wrappers or not seg.wrappers & shellscan._FEEDS:
        return words
    marks, out, put = shellscan.replace_marks(seg), [], False
    for w in words:
        mark = next((m for m in marks if m in w.text), None)
        if mark:
            head, _mark, tail = w.text.partition(mark)
            w, put = shellscan.unknown_word(mark, seg.source, head, tail), True
        out.append(w)
    return out if put else out + [shellscan.unknown_word("", seg.source)]


def wipes_system(cmd, cwd=None, raw_disk=None, windows=None):
    """这条命令是不是冲着整个系统 / 整个主目录 / 整块磁盘去的（灾难级）。raw_disk＝裸盘设备的正则（真源在 fsafety）。"""
    return _wipes_segments(shellscan.parse(cmd, cwd, windows), raw_disk)


def _removals(seg, names):
    """只拆命令名、开关及操作数。保留原词，路径和文件系统检查由调用方逐次做。"""
    program, args = _split(seg)
    words = seg.words
    if program in shellscan._BOXES:
        elsewhere = shellscan.box_start(seg)
        if elsewhere >= 0 and _outside(seg):
            words = words[:elsewhere]
    targets = ()
    for j, word in enumerate(words):
        name = names.get(word.text)
        if name is None:
            name = names[word.text] = shellscan.command_name(word.text)
        if name in _RM and not word.opaque:
            rest = seg.words[j + 1:]
            flags = _flags(rest)
            if _has_short(flags, "rRf") or "--recursive" in flags or "--force" in flags:
                targets = _operands(rest)
            break
    starts = _find_delete_starts(args) if program == "find" else ()
    return program, args, targets, starts


@_one_command
def _wipes_segments(segments, raw_disk):
    names, layouts = {}, {}
    previous = None
    place = None
    for seg in segments:
        if seg.box is not None and _away(seg):
            continue
        if (seg._head.at < 0 and seg._head.i == 1 and not seg.writes and len(seg.words) == 1
                and not seg._head.wrappers):
            # 唯一的词已识别为赋值或控制词，既没有程序和参数，也没有写重定向。
            continue
        # 只读解析时不同来源也可共享词和程序头。只拆字面量，重定向、目录和管道源仍按段检查。
        if previous is not None and previous[0] is seg.words and previous[1] is seg._head:
            layout = previous[2]
        else:
            # 命令头可按对象查找。不同的词可能共用一个头，仍要逐次核对原词列表。
            saved = layouts.get(seg._head)
            if saved is not None and saved[0] is seg.words:
                previous = saved
                layout = saved[2]
            else:
                layout = _removals(seg, names)
                program = layout[0]
                if program not in shellscan._BOXES:
                    if (not layout[2] and not layout[3] and (program == "find" or not layout[1] and program not in _KILLERS
                                                           or program in _NOT_EDITING and program not in _COPIES)):
                        layout = None
                    previous = seg.words, seg._head, layout
                    if len(layouts) < 512:
                        layouts[seg._head] = previous
        if layout is None:
            if seg.writes and raw_disk is not None and _disk_targets(seg.writes, seg.shell_cwd, raw_disk):
                return True
            continue
        program, args, targets, starts = layout
        for word in targets:
            # 名单里的同一词可能连续出现。只复用解析出的字符串，每个目标都要核对当前目录与环境。
            if not (word.glob or word.opaque or word.whole or word.listed or "~" in word.text):
                if place is None:
                    place = _inputs.get().place
                for path in place(word.text, word.glob, seg.cwd):
                    if is_critical_dir(path) or _in_system_tree(path):
                        return True
            elif _wiped_by(seg, word):
                return True
        if program in _RM and not seg._head.wrappers and not seg.writes:
            # 本地 rm 的目标已逐个检查，只有包装命令和重定向可能再提供其他目标。
            continue
        if program in _KILLERS and not shellscan._FEEDS.isdisjoint(seg.wrappers) and any(w.listed and _wiped_by(seg, w) for w in _victims(seg, args)):
            return True
        for word in starts:
            if _wiped_by(seg, word):
                return True
        if program in ("chmod", "chown", "chgrp"):
            flags = _flags(args)
            if _has_short(flags, "R") or "--recursive" in flags:
                for w in _operands(args)[1:]:
                    if any(_PERM_DIRS.search(p) for d in _dirs(seg, w) for p in _places(w, d)):
                        return True
        if raw_disk is not None:
            if seg.writes and _disk_targets(seg.writes, seg.shell_cwd, raw_disk):
                return True
            if program == "tee":
                targets = _operands(args)
            elif program in ("cp", "mv", "install", "ditto", "rsync", "pv"):
                targets = _operands(args)[-1:]
            elif program == "dd":
                targets = [Word(w.text[3:], w.opaque) for w in args if w.text.startswith("of=")]
            else:
                continue
            if _disk_targets(targets, seg.cwd, raw_disk):
                return True
    return False


def _disk_targets(words, here, raw_disk):
    for word in words:
        if word.text and not word.opaque:
            for path in (posixpath.normpath(word.text), _resolve(word, here) or ""):
                if raw_disk.match(path):
                    return True
    return False


def _all_of_here(word):
    """. .. * ./* ../* 这种「当前目录（或上级）里的全部」。"""
    rest = re.sub(r"^(?:\.\.?/+)+", "", word.text)
    return rest in ("", ".", "..") or bool(word.glob and _GLOB_TAIL.match(rest))


# 算不出来的那截万一是空的，"$X/名字" 就成了 /名字；万一是主目录，就成了 ~/名字。名字是这几个时不能当没事
_GUARDED = ("etc usr bin sbin lib lib32 lib64 libx32 boot root sys proc dev var system library private home users applications volumes mnt media "
            "opt srv data cores network nix snap").split() + _HOME_NAMES
_GUARDED_WINDOWS = ["windows", "users", "program files", "program files (x86)", "programdata"] + _HOME_NAMES


def _guarded(parts, windows=False):
    """/这一截 或 ~/这一截 是不是要害。最后一段可以带通配：*.log 哪个都对不上，l* 对得上 lib。
    windows＝在 Windows 上：看的是 C:\\这一截，"$X\\bin"、"$X\\lib" 只是项目里的目录。"""
    if _SYSTEM_TREE.search(("c:/" if windows else "/") + "/".join(parts)):
        return True
    return len(parts) == 1 and any(fnmatchcase(name, fold(parts[0])) for name in (_GUARDED_WINDOWS if windows else _GUARDED))


def _unclear(word, cwds):
    """整个删掉这个词指的地方，说不说得清删的是哪一类东西。算不出来的部分前后写死的字也看：
    "$X/build"、dist/$V、build-$(date) 看得出是哪个目录里的什么；"$X"、"$X"/*、"$HOME/$X" 看不出。"""
    for cwd in cwds:
        if _unclear_from(word, cwd):
            return True
    return False


def _unclear_from(word, cwd):
    if not word.opaque:
        if (cwd and not shellscan.partly(cwd)) or word.text.startswith("/") or shellscan._DRIVE.match(word.text):
            return False
        if cwd is None:
            return _all_of_here(word)
        word = shellscan.within(word, cwd)             # cd "$X/build" && rm -rf *：前面那截跟着目录走
    elif word.listed and _bare(word):
        return _batch(word.listed) == "unclear"
    before, after = word.edges
    if not before and not after:
        return True
    glued, *rest = after.split("/")
    parts = ["*" + glued] if glued else []             # "$X-build"：名字以写死的字结尾
    for part in rest:
        if part == "..":
            if not parts:
                return True
            parts.pop()
        elif part not in ("", "."):
            parts.append(part)
    while parts and word.glob and _GLOB_TAIL.match(parts[-1]):
        parts.pop()
    if parts:
        return _guarded(parts, word.windows)
    if not before:
        return True
    folder, slash, name = before.rpartition("/")
    base = Word(folder or ("/" if slash else "."), False, word.glob)
    if not name.strip("."):                            # dist/$V：最坏是把 dist 整个删掉，按它判
        return bool(name) or _wiped(base, cwd) or _unclear_from(base, cwd)
    place = _resolve(base, cwd)                        # build-$V：那个目录里以 build- 开头的东西
    if place is None or place == "/" or is_critical_dir(place):
        if any(fnmatchcase(g, fold(name) + "*") for g in _GUARDED):
            return True
    return place is not None and _wiped(Word(posixpath.join(place, name)), None)


_FIND_ACTIONS = shellscan._FIND_RUNS | {"-delete"}


def _find_delete_starts(args):
    """只有带删除或执行动作的 find 才需要进一步拆分查找起点。"""
    for w in args:
        if w.text in _FIND_ACTIONS:
            starts, narrowed, kills = _find_parts(args)
            return starts if kills and not narrowed else ()
    return ()


def _delete_arguments(seg, program, args):
    """递归删除与强制删除都要核对个人目录，前者还要检查未知路径。"""
    if program == "find":
        return _find_delete_starts(args), True
    if program in _RM:
        flags = _flags(args)
        recursive = _has_short(flags, "rR") or "--recursive" in flags
        if recursive or _has_short(flags, "f") or "--force" in flags:
            return _victims(seg, args), recursive
    return (), False


def _delete_kind(seg, words, recursive):
    for word in words:
        if word.listed and _bare(word):
            if _batch(word.listed) == "home":
                return KIND_HOME
        else:
            for cwd in _dirs(seg, word):
                for path in _places(word, cwd):
                    if _is_home_folder(path):
                        return KIND_HOME
    if recursive:
        known = seg.cwd and not shellscan.partly(seg.cwd)
        for word in words:
            if known and not word.opaque and (not word.glob or seg.shell_cwd == seg.cwd):
                continue
            if _unclear(word, _dirs(seg, word)):
                return KIND_UNCLEAR
    return ""


def _deletes_all(seg):
    """有没有整个删东西；容器里挂进来的是哪儿说不清时用。"""
    program, args = _split(seg)
    if program == "find":
        _starts, narrowed, kills = _find_parts(args)
        return kills and not narrowed
    return program in _RM and (_has_short(_flags(args), "rR") or "--recursive" in _flags(args))


# ─────────────── 管道里来的内容被当成代码跑 ───────────────
_SHELL_RUNNERS = (shellscan._SHELLS - {"su"}) | {"pwsh", "powershell", "cmd"}
# 解释器 → 后面直接写代码（或模块名）的短开关字母
_CODE_RUNNERS = {"python": "cm", "pypy": "cm", "node": "ep", "nodejs": "ep", "deno": "", "bun": "e", "perl": "eE", "ruby": "e", "php": "r", "lua": "e", "osascript": "e"}
_STDIN_FILES = {"-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"}
_RUNS_INPUT = re.compile(r"\b(?:exec|eval|compile|system|popen|spawn|subprocess|child_process|Function|instance_eval|runpy)\b")
_FED_WORD = re.compile(r"""["'\s]*\$(?:[@*0-9]|\{[@*0-9]\})["'\s]*""")                # bash -c '$0'、bash -c '"$@"'


def _runs_input(seg):
    """这一段会不会把管道里来的内容当代码跑。代码和脚本文件写在命令行上的不算：看得见要跑什么。"""
    program, args = _split(seg)
    base = re.sub(r"[\d.]+$", "", program) if program[-1:].isdigit() or program.endswith((".", "\n")) else program
    letters = _CODE_RUNNERS.get(base)
    if program and letters is None and program not in _SHELL_RUNNERS:
        return False
    texts = [w.text for w in args]
    if seg.wrappers & shellscan._FEEDS:                # xargs、parallel 把输入当参数，不是当脚本
        if not program:
            return "parallel" in seg.wrappers          # 光一个 parallel：每一行都当命令跑
        if program in _SHELL_RUNNERS:
            code, _stdin, k = shellscan.shell_command(seg.words, seg.at)
            if k >= len(seg.words):                    # xargs bash -c、xargs bash：跑什么全看喂进来的
                return code or bool(seg.fetched) or seg.source is None
            marks = shellscan.replace_marks(seg) or ("{}",)
            what = seg.words[k].text
            return code and (what.strip("\"' ") in marks or bool(_FED_WORD.fullmatch(what)) or (bool(seg.fetched) and any(m in what for m in marks)))
        return bool(texts and letters and re.fullmatch("-[A-Za-z]*[%s]" % letters, texts[-1]))      # xargs python3 -c
    if any(t in _STDIN_FILES for t in texts) and (program in _SHELL_RUNNERS or (seg.fetched and letters is not None)):
        return True
    if program in ("pwsh", "powershell", "cmd"):
        return True
    if program in _SHELL_RUNNERS:
        code, stdin, k = shellscan.shell_command(seg.words, seg.at)
        return code or stdin or k >= len(seg.words)
    if not seg.fetched or letters is None:
        return False
    skip = False
    for k, t in enumerate(texts):
        if skip:
            skip = False
        elif t in ("--eval", "--print") or (letters and re.fullmatch("-[A-Za-z]*[%s]" % letters, t)):
            return bool(_RUNS_INPUT.search(" ".join(texts[k + 1:k + 2]))) or texts[k + 1:k + 2] == ["code"]
        elif t in ("-W", "-X", "--require"):           # 带一个值的开关，值不是脚本
            skip = True
        elif not t.startswith("-"):
            return False
    return True


def pipes_into_interpreter(cmd, downloaded=False, windows=None):
    """管道里来的内容是不是直接交给外壳或解释器跑（中间隔着 timeout、xargs、setsid、一层括号都算）。
    外壳不问上游是谁；python、node 这类要上游是下载或解码。downloaded＝只认下载来的。"""
    if "|" not in (cmd or "") and ">(" not in (cmd or ""):
        return False
    return any(seg.fed and (seg.fetched == 2 or not downloaded) and _runs_input(seg) for seg in shellscan.parse(cmd, None, windows, _readonly=True))


# ─────────────── 挂着步骤计划也要当场确认的几类 ───────────────
KIND_SYSTEM = "改系统设置"
KIND_ADMIN = "用管理员权限执行"
KIND_EGRESS = "往外发数据"
KIND_SECRET = "读取这台电脑保存的口令或别的程序的环境变量"
KIND_UNCLEAR = "整个删掉一个事先算不出在哪的位置"
KIND_HOME = "整个删掉桌面、文档、下载这类个人文件夹"
KIND_FLOW = "直接改动已保存的操作流程（平时请用 rpa_generate_flow 或流程面板）"


def _first(args):
    return next((a for a in args if not a.startswith("-")), "")


def _verb(*names):
    """第一个不带横杠的参数是这些动作之一。"""
    allowed = {n.lower() for n in names}
    return lambda args: _first(args).lower() in allowed


def _unless(*reads):
    """除了这些只查看的动作（或不带参数），都算改。"""
    allowed = {r.lower() for r in reads}

    def check(args):
        head = args[0].lower() if args else ""
        first = _first(args).lower()
        return bool(args) and not ({head, first} & allowed)
    return check


def _any(*prefixes):
    """参数里有以这些开头的。"""
    return lambda args: any(a.lower().startswith(p) for a in args for p in prefixes)


def _always(args):
    return True


def _with_args(args):
    return bool(args)


_IP_CHANGES = {"add", "del", "delete", "set", "change", "replace", "flush", "append", "prepend"}
_SYSTEMCTL_READS = ("status", "show", "cat", "help", "is-active", "is-enabled", "is-failed", "is-system-running", "get-default",
                    "show-environment", "--version", "--help")

_SYSTEM_PROGRAMS = {
    # macOS
    "launchctl": _unless("list", "print", "print-cache", "print-disabled", "blame", "dumpstate", "procinfo", "hostinfo", "resolveport",
                         "error", "variant", "version", "help", "getenv", "managerpid", "manageruid", "managername", "plist"),
    "defaults": _verb("write", "delete", "rename", "import"),
    "spctl": _unless("--status", "--assess", "-a", "--list", "-v"),
    "csrutil": _unless("status", "report"),
    "nvram": lambda args: any("=" in a or a in ("-c", "-d", "-f") for a in args),
    "pmset": _unless("-g"),
    "networksetup": lambda args: bool(args) and not re.match(r"-(?:get|list|show|is|print|version|help)", args[0].lower()),
    "systemsetup": lambda args: bool(args) and not re.match(r"-(?:get|list|print|version|help)", args[0].lower()),
    "scutil": lambda args: not args or any(a in ("--set", "--renew") for a in args) or ("--nc" in args and bool({"start", "stop"} & set(args))),
    "dscl": lambda args: any(re.match(r"-?(?:create|delete|append|merge|change|changei|passwd|import)$", a.lower()) for a in args),
    "dseditgroup": lambda args: any(a.lower() in ("edit", "create", "delete") for a in args),
    "sysadminctl": lambda args: bool(args) and not all("status" in a.lower() or not a.startswith("-") for a in args),
    "pfctl": lambda args: bool(args) and not any(a.startswith("-s") for a in args),
    "kextload": _always, "kextunload": _always, "kmutil": _verb("load", "unload", "install", "create", "configure-boot", "clear-staging"),
    "systemextensionsctl": _verb("reset", "uninstall", "developer", "gc"),
    "tmutil": _unless("status", "latestbackup", "listbackups", "listlocalsnapshots", "listlocalsnapshotdates", "destinationinfo", "compare",
                      "uniquesize", "isexcluded", "machinedirectory", "version", "currentphase", "calculatedrift", "help"),
    "installer": _any("-target", "-tgt"),
    "softwareupdate": _any("-i", "--install", "--fetch-full-installer", "--ignore", "--reset-ignored", "--schedule", "--background", "--set-catalog"),
    "profiles": _unless("list", "show", "status", "help", "version", "-p", "-c", "-l", "-s"),
    "tccutil": _always, "bless": _always, "authchanger": _always, "bputil": _always,
    "fdesetup": _unless("status", "list", "isactive", "version", "help", "haspersonalrecoverykey", "hasinstitutionalrecoverykey", "supportsauthrestart"),
    "diskutil": lambda args: _unless("list", "info", "information", "activity", "listfilesystems", "verifydisk", "verifyvolume", "apfs", "cs",
                                     "corestorage", "ar", "appleraid", "quiet")(args)
    or any(re.match(r"(?:delete|add|change|encrypt|decrypt|unlock|lock|create|resize|update|merge|convert)", a.lower()) for a in args[1:2]),
    # Linux
    "systemctl": lambda args: bool(_first(args)) and not _first(args).lower().startswith("list-") and _first(args).lower() not in _SYSTEMCTL_READS,
    "loginctl": lambda args: bool(_first(args)) and not re.match(r"(?:list|show|session-status|user-status|seat-status)", _first(args)),
    "hostnamectl": lambda args: _first(args).startswith("set-") or (_first(args) == "hostname" and len(args) > 1),
    "timedatectl": lambda args: _first(args).startswith("set-"), "localectl": lambda args: _first(args).startswith("set-"),
    "journalctl": _any("--vacuum", "--rotate", "--flush", "--relinquish-var"),
    "sysctl": lambda args: any("=" in a or a in ("-w", "--write", "-p", "--load", "--system", "-f") or a.startswith(("-p", "--load=")) for a in args),
    "modprobe": lambda args: not any(a in ("-n", "--dry-run", "-c", "--showconfig", "-D", "--show-depends", "-V") for a in args),
    "insmod": _always, "rmmod": _always, "depmod": _always, "update-rc.d": _always, "chkconfig": _with_args, "rc-update": _with_args,
    "initctl": _verb("start", "stop", "restart", "reload"), "visudo": _always, "vipw": _always, "vigr": _always,
    "chsh": _always, "chfn": _always, "pwck": _always, "batch": _always, "atrm": _always,
    "at": lambda args: bool(args) and not any(a in ("-l", "-c", "-V") for a in args),
    "update-grub": _always, "grub-install": _always, "grub2-install": _always, "grub-mkconfig": _always, "grub2-mkconfig": _always,
    "efibootmgr": lambda args: any(re.match(r"-[a-z]*[bBcnoOaA]", a) for a in args),
    "dpkg-reconfigure": _always, "update-alternatives": _any("--set", "--install", "--config", "--remove", "--auto"),
    "setenforce": _always, "semanage": _with_args, "setsebool": _always, "setcap": _always,
    "gsettings": _verb("set", "reset", "reset-recursively"), "dconf": _verb("write", "reset", "load", "update"),
    "ip": lambda args: bool(_IP_CHANGES & {a.lower() for a in args}),
    "ifconfig": lambda args: len([a for a in args if a != "-a"]) > 1, "route": _verb("add", "delete", "del", "change", "flush"),
    "ifup": _always, "ifdown": _always, "resolvectl": _verb("dns", "domain", "default-route", "dnssec", "revert", "flush-caches", "dnsovertls"),
    "nmcli": lambda args: bool({"up", "down", "add", "modify", "delete", "connect", "disconnect", "on", "off", "edit", "import"} & set(args)),
    "firewall-cmd": lambda args: any(re.match(r"--(?:add|remove|set|reload|complete-reload|permanent|zone-|new|delete|change|panic)", a) for a in args),
    "cryptsetup": _unless("status", "luksdump", "isluks", "luksuuid", "benchmark", "--version", "--help"),
    "zpool": _unless("list", "status", "get", "iostat", "history", "version", "events"), "zfs": _unless("list", "get", "diff", "version", "holds"),
    "mdadm": lambda args: bool(args) and not any(a in ("--detail", "-D", "--examine", "-E", "--query", "-Q", "--version", "-V") for a in args),
    "tune2fs": lambda args: not all(a == "-l" or not a.startswith("-") for a in args),
    **{name: _always for name in ("lvcreate", "lvextend", "lvresize", "lvreduce", "lvconvert", "lvchange", "vgcreate", "vgextend", "vgreduce",
                                  "vgchange", "pvcreate", "pvresize", "pvmove", "resize2fs", "xfs_growfs", "losetup")},
}
_CURL_VALUES = "AbcCdDeEFHKmoPQrtTuUwxXyYz"      # curl 后面带一个值的短开关
_CURL_SENDS = ("--form", "--form-string", "--json", "--upload-file", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode")


def _curl_sends(args):
    """curl 是不是在往外发东西：表单、上传、带数据、POST 这几种方法。短开关可以连写（-sF、-sSTa.zip、-sXPOST），
    只看一簇里第一个带值的字母，它后面的是值：-oTest.zip 是存成 Test.zip，不是上传。"""
    words = iter(args)
    for text in words:
        name, eq, value = text.partition("=")
        if text.startswith("--"):
            letter = "F" if any(shellscan._same_long(name, x) for x in _CURL_SENDS) else "X" if shellscan._same_long(name, "--request") else ""
        else:
            at = shellscan._value_letter(text, _CURL_VALUES) if text.startswith("-") else 0
            letter, value = text[at:at + 1] if at else "", text[at + 1:]
        if letter:
            value = value or next(words, "")
            if letter in "FTd" or (letter == "X" and value.upper() in ("POST", "PUT", "DELETE", "PATCH")):
                return True
    return False


_EGRESS_PROGRAMS = {
    "curl": _curl_sends,
    "ssh": lambda args: not (args and args[0] in ("-V", "-Q", "-G")), "sshpass": _always, "ftp": _always, "lftp": _always, "tftp": _always,
    "telnet": _always, "socat": _always, "mail": _always, "mailx": _always, "s-nail": _always, "sendmail": _always, "mutt": _always, "msmtp": _always,
    "rclone": _verb("copy", "copyto", "move", "moveto", "sync", "bisync", "rcat", "serve", "mount"),
    # nc -z 只探端口通不通，不发内容
    **{name: lambda args: not any(re.match(r"-[a-zA-Z]*z", a) for a in args) for name in ("nc", "ncat", "netcat")},
}
_SECRET_PROGRAMS = {
    "security": _unless("list-keychains", "default-keychain", "login-keychain", "show-keychain-info", "find-certificate", "find-identity",
                        "verify-cert", "cms", "error", "help", "smartcards"),
    "secret-tool": _always, "kwallet-query": _always, "pass": _with_args, "keyctl": _verb("print", "pipe", "read"),
    "gpg": _any("--export-secret", "--decrypt", "-d"), "gpg2": _any("--export-secret", "--decrypt", "-d"),
    "ps": lambda args: ps_shows_env(args),
}
_ADMIN = {"sudo", "doas"}
_ADMIN_PROGRAMS = {"su", "pkexec", "run0", "sudoedit"}


def ps_shows_env(args):
    """ps 的这组参数会不会把进程的环境变量打出来（里面常有令牌、密钥）。白名单式：认不准就当会。

    「ps -ef」的 e 是「所有进程」，「ps ef」「ps auxe」的 e 却是「带上环境变量」，macOS 是 -E；Linux 上「-auxe」解析不了还会
    退回去按不带横杠的读——所以带 e 的只认 -e 打头的那几种标准写法。"""
    value_of = ""
    for a in args:
        if value_of:
            if value_of in "oO" and "env" in a.lower():
                return True
            value_of = ""
            continue
        if a.startswith("--"):
            if "env" in a.lower() or not re.fullmatch(r"--[a-z-]+(?:=[\w%+:,.=-]*)?", a):
                return True
            if a in ("--format", "--pid", "--ppid", "--user", "--User", "--group", "--Group", "--sort", "--tty", "--sid", "--cols", "--rows", "--width"):
                value_of = "o"
            continue
        dashed = a.startswith("-") and len(a) > 1
        letters = a[1:] if dashed else a
        if re.fullmatch(r"[\d,]+", letters):  # ps 123：看某几个进程
            continue
        m = re.match(r"([A-Za-z]*?)([oOpUuGgtTC])([^A-Za-z].*)$", letters)  # -opid,comm 不会走到这；-p123 会
        if m:
            letters = m.group(1) + m.group(2)
            if "env" in m.group(3).lower():
                return True
        elif letters[-1:] in ("o", "O", "p", "U", "u", "G", "g", "t", "C") and (dashed or letters[-1:] in "oOpUt"):
            value_of = letters[-1]
        if not re.fullmatch(r"[A-Za-z]+", letters) or "E" in letters:
            return True
        if "e" in letters and not (dashed and re.fullmatch(r"e[fFlyLjHwMcZTo]*", letters)):
            return True
        if value_of == "u" and not dashed:
            value_of = ""
    return False


def _part(word, text):
    """词里的一截当路径用。开头的 ~ 当主目录：有的外壳会替 --output=~/x、-o~/x 展开，宁可多认。"""
    cut = len(word.text) - len(text)
    marked = word.marked[cut:] if word.text.endswith(text) and shellscan._UNKNOWN not in word.marked[:cut] else ""
    home = text == "~" or text.startswith("~/")
    return Word(os.path.expanduser("~") + text[1:] if home else text, word.opaque, word.glob, word.raw, "" if home else marked)


def _option_values(args, short="", long=()):
    """这些开关带的值，当路径用。"""
    return [_part(w, w.text[k:]) if k else w for w, k in shellscan.option_values(args, short, long)]


def _system_write_targets(seg, split=None):
    """这一段会往哪些路径写（tee、sed -i、cp / mv / ln 的目标、下载和解压到哪…）。重定向另算：它归外壳管，按外壳的目录。
    Windows 的 copy、xcopy、robocopy、move 也在这里判：shellscan 已经换算成 cp、mv，%WINDIR% 这类变量也换好了。"""
    out = []
    program, args = split or _split(seg)
    if program in ("tee", "touch", "truncate", "mkdir", "rm", "unlink", "shred", "rmdir", "mv", "chflags", "ed", "ex"):
        out += _operands(args)
    if program in ("cp", "ln", "install", "mv"):
        into = _option_values(args, "t", ("--target-directory",))
        out += into or _operands(args)[-1:]
    elif program in ("ditto", "rsync"):
        out += _operands(args)[-1:]
    elif program in ("sed", "perl", "ruby") and any(re.match(r"-[a-zA-Z0-9]*i|--in-place", f) for f in _flags(args)):
        out += _operands(args)
    elif program == "dd":
        out += [Word(w.text[3:], w.opaque) for w in args if w.text.startswith("of=")]
    elif program == "curl":
        flags = _flags(args)
        out += _option_values(args, "o", ("--output", "--output-dir"))
        if any(re.match(r"-[a-zA-Z]*O|--remote-name", f) for f in flags) and "--output-dir" not in flags:
            out += [Word(".")]
    elif program == "wget":
        into = _option_values(args, "OP", ("--output-document", "--directory-prefix"))
        out += (into or [Word(".")]) + _option_values(args, "o", ("--output-file",))
    elif program in ("tar", "bsdtar"):
        flags = _flags(args)
        modes = set("".join(t.lstrip("-") for t in [w.text for w in args[:1]] + flags if re.fullmatch(r"-?[a-zA-Z]+", t)))   # tar 的 xzf / -xzf
        if "x" in modes or {"--extract", "--get"} & set(flags):
            out += _option_values(args, "C", ("--directory", "--cd")) or [Word(".")]
        elif modes & set("cru") or {"--create", "--append", "--update"} & set(flags):      # 打包：写的是那个包
            out += _option_values(args, "f", ("--file",)) + (_operands(args)[1:2] if not args[0].text.startswith("-") else [])
    elif program == "unzip":
        if not any(re.match(r"-[a-zA-Z]*[lptvzZ]", f) for f in _flags(args)):
            out += _option_values(args, "d") or [Word(".")]
    elif program in ("7z", "7za", "7zz", "7zr"):
        ops = _operands(args)
        out += _option_values(args, "o") or ([Word(".")] if ops[:1] and ops[0].text in ("x", "e") else [])
    elif program == "zip":
        out += _option_values(args, "Ob", ("--output-file", "--temp-path")) or _operands(args)[:1]
    elif program == "patch":
        out += (_operands(args) or [Word(".")]) + _option_values(args, "od", ("--output", "--directory"))
    return [w for w in out if w.text != "-"] if out else out       # 单独一个 - 是标准输出


_HARMLESS_DEV = re.compile(r"^/dev/(?:null|zero|stdout|stderr|stdin|tty|fd/\d+)$")

# 提到登录启动项也不要紧的程序：只看不改的、外壳自带的；cp 这几个往哪写上面已经认准了，来源是启动项不算改。
_NOT_EDITING = frozenset(
    "cat ls less more head tail grep egrep fgrep rg ag diff cmp comm wc file stat md5 md5sum shasum sha1sum sha256sum sha512sum b2sum cksum od hexdump strings "
    "echo printf test [ [[ ]] du cut nl tac rev fold column paste join expand unexpand tr readlink realpath basename dirname jq bat which type mdls lsof cloc "
    "cp ln install ditto rsync shellcheck open xdg-open "
    "cd chdir pushd popd pwd source . export declare typeset local readonly unset set alias true false : exit return "
    "for select case in fi done esac function sleep wait read "
    "dir findstr explorer get-childitem gci get-content gc get-item test-path select-string get-filehash".split())
_COPIES = {"cp", "ln", "install", "ditto", "rsync"}
_PLUTIL_READS = {"-lint", "-p", "-type"}
_ONLY_PACKS = re.compile(r"-?[cvzjJaLhpPSfCXT]+|--(?:create|file|directory|exclude|gzip|bzip2|xz|zstd|auto-compress|verbose|dereference|no-recursion|no-xattrs)(?:=.*)?")


def _only_looks(seg, program, args, is_readonly):
    """这个程序平时会改文件，但这么用只是看看。"""
    texts = [w.text for w in args]
    # 能自动跑的只读命令（git diff、git log、tree…）自然不是在改：用同一份白名单，它已经把 --output、-o 这类会写文件的排除了
    if (is_readonly is not None and program not in ("npm", "pip", "pip3") and not any(shellscan._ASSIGN.match(w.text) for w in seg.words[:seg.at])
            and is_readonly(" ".join([seg.words[seg.at].text] + [shlex.quote(t) for t in texts]))):
        return True
    if program == "git":
        return texts[:1] in (["add"], ["commit"])
    if program == "sed":
        return not any(re.match(r"-[a-zA-Z0-9]*i|--in-place", t) for t in texts)
    if program == "find":                                          # -exec 后面跟的也得是只看不改的（plutil -lint、grep…；cp 会把 {} 当成写到哪）
        runs = [shellscan.Segment(args[k + 1:]) for k, t in enumerate(texts) if t in shellscan._FIND_RUNS]
        return not any(t.startswith(("-fprint", "-fls")) or t == "-delete" for t in texts) and all(
            r.program in _NOT_EDITING - _COPIES or (r.program == "plutil" and r.args[:1] and r.args[0].text in _PLUTIL_READS) for r in runs)
    if program == "sort":                                          # -o 写文件，--compress-program 会另起程序
        return not any(re.match(r"-[A-Za-z]*o|--o|--c.*o", t) for t in texts)
    if program == "uniq":                                          # 第二个文件名是写到哪
        return len([w for w in _operands(args) if not w.text.isdigit()]) < 2
    if program in ("awk", "gawk", "mawk", "nawk"):                 # 程序里带 > | system 的会写文件或另起程序
        return not any(re.search(r"[>|@]|system", t) or (t.startswith("-") and not re.match(r"-[Fv]|--$", t)) for t in texts)
    if program in ("tar", "bsdtar"):                               # 打包：来源是启动项不算改；包写到哪上面已经认准了
        flags = texts[:1] + [t for t in texts[1:] if t.startswith("-")]
        return any(t == "--create" or (t[:2] != "--" and "c" in t) for t in flags) and all(map(_ONLY_PACKS.fullmatch, flags))
    if program == "zip":
        return not any(t.startswith("-") and not re.fullmatch(r"-[0-9rjqvyX]+", t) for t in texts)
    return program == "plutil" and texts[:1] and texts[0] in _PLUTIL_READS


# Windows 上登录就会运行的位置（清单在 sensitive_paths.json 的 windowsStartupPatterns）写在命令里的样子。
# PowerShell 和别的语言的代码不按词拆，shell:startup、GetFolderPath('Startup') 这些又不是路径，所以这里按字面认；同时有写东西的动作才算。
_SEP = r"[\\/\"',\s]{1,6}"
_WINDOWS_STARTUP = re.compile(
    r"(?:start[\s^`]{1,3}menu|startm~\d)" + _SEP + "programs" + _SEP + r"startup\b|\bshell:(?:common )?startup\b"
    r"|\b(?:GetFolderPath|SpecialFolders?)\b[^\n;&|]{0,60}?startup\b"
    r"|(?:documents|文档)" + _SEP + "(?:windows)?powershell" + _SEP + r"(?:[^\\/\"'\s]{0,40}_)?profile\.ps1", re.I)
_WRITING = re.compile(
    r"\b(?:x?copy\w*|robocopy|move|mklink|ren|rename|del|erase|rd|rmdir|cp|cpi|mv|mi|ln|ni|sc|ac|tee|rm|ri|curl|wget|iwr|irm|certutil|expand|save\w*|write(?!-)\w*|append\w*|download\w*"
    r"|(?:Copy|Move|New|Set|Rename|Remove|Clear)-Item|(?:Set|Add|Clear)-Content|Out-File|Tee-Object|Export-\w+|Expand-Archive|CreateShortcut|Start-BitsTransfer|Invoke-(?:WebRequest|RestMethod))\b"
    r"|(?<![-=])>(?!\s*(?:[>&]|nul\b|\$null\b|/dev/null\b))", re.I)
# $PROFILE 就是 PowerShell 的 profile.ps1。sh 里也常有人拿它当普通变量（aws --profile $PROFILE），所以只认直接往它里面写的
_WRITES_PROFILE = re.compile(
    r"(?:(?<![-=])>|\b(?:(?:Set|Add|Clear)-Content|Out-File|Tee-Object|(?:Copy|Move|New|Rename|Remove)-Item)\b[^\n;&|]*?|\b(?:Write|Append)All\w*\()[\s\"'\\]*\$PROFILE\b", re.I)


def _writes_windows_startup(cmd):
    # 每个模式都含 startup 或 profile。非 ASCII 仍交给 re.I（例如带点的 İ）。
    if cmd.isascii():
        lower = cmd.lower()
        if "startup" not in lower and "profile" not in lower:
            return False
    return bool((_WINDOWS_STARTUP.search(cmd) and _WRITING.search(cmd)) or _WRITES_PROFILE.search(cmd))


def _mentions(words, here, resolved=None):
    """这些词可能指的路径：词本身、--x=值 的值、-o路径 这种粘着写的后半截。"""
    for w in words:
        # _resolve 只用 text、opaque、glob 和目录。仅本次调用共用纯字符串计算，
        # 涉及 ~ 的路径每次都实时展开，文件与权限仍由原规则逐项检查。
        if resolved is not None and "~" not in w.text:
            key = (w.text, w.opaque, w.glob, here)
            if key in resolved:
                yield from resolved[key]
                continue
        else:
            key = None
        parts = {w.text, w.text.partition("=")[2]}
        if w.text.startswith("-") and re.match(r"-[A-Za-z0-9]", w.text):
            parts |= {w.text[k:] for k in range(2, min(len(w.text), 9))}
        paths = []
        for text in parts:
            p = _resolve(_part(w, text), here) if text else None
            if p:
                paths.append(p)
                yield p
        if key is not None and len(resolved) < 1024:
            resolved[key] = paths


_SHELL_CHECK = re.compile(r"-[A-Za-z]*n[A-Za-z]*")


def _edit_arguments(seg, program, args):
    """外壳自身的开关与脚本文件不是写入目标。只检查语法时不处理后续参数。"""
    if program not in _SHELL_RUNNERS:
        return args
    _code, _stdin, k = shellscan.shell_command(seg.words, seg.at)
    if any(_SHELL_CHECK.fullmatch(w.text) for w in seg.words[seg.at + 1:k]):
        return None
    return seg.words[k + 1:]


def _set_inputs(words):
    """集合只需插入一次相邻的同一个字面量，保留所有原始操作数供逐项检查。"""
    previous = None
    for word in words:
        if word is previous and "~" not in word.text:
            continue
        previous = word
        yield word


def _file_arguments(seg, split, resolved):
    """保留参数与纯字符串形式的路径。目录归属、权限、外部文件状态均在使用时检查。"""
    program, words = split
    written = {p for w in seg.writes for p in _places(w, seg.shell_cwd)}
    deletes = program in _KILLERS or program == "rmdir"
    # Windows Temp 内的日常清理不算改系统，整个 Temp 目录仍算。
    written |= {p for w in _set_inputs(_system_write_targets(seg, split)) for d in _dirs(seg, w) for p in _places(w, d)
                if not ((deletes or w.windows) and _IN_WIN_TEMP.match(p + "/" * (w.glob or not deletes)))}
    written = {p for p in written if not _HARMLESS_DEV.match(p)}
    edits = None
    names = ()
    if program and program not in _NOT_EDITING and program not in _SYSTEM_PROGRAMS:
        edits = _edit_arguments(seg, program, words)
        if edits:
            names = set(_mentions(_set_inputs(edits), seg.cwd, resolved))
    removed, recursive = _delete_arguments(seg, program, words)
    # 目录和目标都已知时，普通参数可沿用本段的路径拆分。保留原顺序和重复次数。
    places = None
    if (removed and seg.cwd and not shellscan.partly(seg.cwd)
            and all(not (w.opaque or w.glob or w.whole or w.listed or "~" in w.text) for w in removed)):
        places = tuple(p for w in removed for p in _places(w, seg.cwd))
    # 检查当前目录在先，参数中的路径在后。顺序和次数与逐项检查相同。
    edits_at = ((seg.cwd,) if seg.cwd and edits is not None else ()) + tuple(names)
    return tuple(written), edits, edits_at, removed, recursive, places


def confirm_kind(cmd, cwd=None, writes_system=None, is_startup=None, is_readonly=None, windows=None, is_flow=None):
    """要当场确认的类名；不属于这几类回空串。writes_system(路径)＝是不是系统位置或登录启动项，is_startup(路径)＝只看登录启动项
    （两份清单都在 fsafety），is_flow(路径)＝是不是产品存操作流程的地方，is_readonly(命令)＝是不是只读命令（白名单也在 fsafety）。"""
    return _confirm_kind(cmd, lambda: shellscan.parse(cmd, cwd, windows), writes_system, is_startup, is_readonly, is_flow)


@_one_command
def _confirm_kind(cmd, parse, writes_system, is_startup, is_readonly, is_flow):
    cmd = cmd or ""
    if (not cmd.isascii() or "administrator" in cmd.lower()) and re.search(r"with\s+administrator\s+privileges", cmd, re.I):
        return KIND_ADMIN
    if "/dev/" in cmd and re.search(r"/dev/(?:tcp|udp)/", cmd):
        return KIND_EGRESS
    if _writes_windows_startup(cmd):
        return KIND_SYSTEM
    # 同一个位置在一条命令里会被问很多遍（长名单逐个代入时上千遍），每遍都要解链接。这一次判定里记住答案就行。
    resolved, layouts = {}, {}
    previous = None
    # 没有程序名的赋值或控制词也不编辑文件。仍逐段检查重定向和管理员包装词。
    simple = (_NOT_EDITING | {""}).difference(_COPIES, _SECRET_PROGRAMS, _EGRESS_PROGRAMS, _SYSTEM_PROGRAMS, _ADMIN_PROGRAMS)
    checks = ((_SECRET_PROGRAMS, KIND_SECRET), (_EGRESS_PROGRAMS, KIND_EGRESS), (_SYSTEM_PROGRAMS, KIND_SYSTEM))
    paths = None
    local = {}
    for seg in parse():
        # 嵌套循环会轮流引用几段。只复用同一组词的参数，当前目录、路径回调和主目录归属仍逐次判断。
        repeated = local.get(seg._head) if local else None
        if (repeated is not None and seg.words is repeated[0] and seg.cwd == repeated[1] and seg.shell_cwd == repeated[2] and not seg.box
                and not seg.writes and not seg.reads and not seg.source and not seg._head.wrappers):
            _, _, _, program, edit_args, edits_at, output, home_path = repeated
            for writes, edits, kind in paths:
                if writes is not None and writes(output):
                    return kind
                if edits is not None and (edits(edits_at[0]) if len(edits_at) == 1 else any(map(edits, edits_at))):
                    if not _only_looks(seg, program, edit_args, is_readonly):
                        return kind
            if _is_home_folder(home_path):
                return KIND_HOME
            continue
        away = _away(seg) if seg.box is not None else ""
        if not away and not seg.writes and seg.program in simple and (not seg._head.wrappers or _ADMIN.isdisjoint(seg._head.wrappers)):
            continue
        saved = previous if previous is not None and previous[0] is seg else layouts.get(seg._head)
        if saved is not None and saved[0] is not seg:
            other = saved[0]
            if (other.words is not seg.words or seg.source or other.cwd != seg.cwd or other.shell_cwd != seg.shell_cwd
                    or seg.writes or other.writes or seg.reads or other.reads or seg.box or other.box):
                saved = None
        if saved is not None:
            previous = saved
            split, layout = saved[1], saved[2]
        else:
            split = _split(seg)
            layout = None
        program, words = split
        if program in _SECRET_PROGRAMS or program in _EGRESS_PROGRAMS or program in _SYSTEM_PROGRAMS:
            args = [w.text for w in words]
            for table, kind in checks:
                check = table.get(program)
                if check and not (away and kind == KIND_SYSTEM) and check(args):
                    return kind
        if away:
            if away == "maybe" and _deletes_all(seg):
                return KIND_UNCLEAR
            continue
        if not _ADMIN.isdisjoint(seg.wrappers) or program in _ADMIN_PROGRAMS:
            return KIND_ADMIN
        if layout is None:
            layout = _file_arguments(seg, split, resolved)
            # 波浪线展开和管道输入依赖环境或上游，不能沿用前一次的结果。
            if (len(layouts) < 512 and not seg.source and not seg.wrappers & shellscan._FEEDS
                    and not any("~" in w.text for w in words)):
                previous = seg, split, layout
                layouts[seg._head] = previous
        written, edit_args, edits_at, removed, recursive, places = layout
        if not written and not removed and not edits_at:
            continue
        if paths is None:
            # 到第一处需要判断路径的操作才分配缓存。缓存只在本次命令内有效。
            writes_system, is_startup, is_flow = (
                f and functools.lru_cache(maxsize=4096)(f) for f in (writes_system, is_startup, is_flow))
            paths = ((writes_system, is_startup, KIND_SYSTEM), (is_flow, is_flow, KIND_FLOW))
        for writes, edits, kind in paths:
            if written and writes is not None and (writes(written[0]) if len(written) == 1 else any(map(writes, written))):
                return kind
            if edits_at and edits is not None and (edits(edits_at[0]) if len(edits_at) == 1 else any(map(edits, edits_at))):
                if not _only_looks(seg, program, edit_args, is_readonly):
                    return kind
        if places is not None:
            if (len(local) < 128 and program in _RM and not seg.wrappers and not seg.box and not seg.source and not seg.reads and not seg.writes
                    and len(places) == len(written) == 1 and edits_at and not any("~" in w.text for w in words)):
                local[seg._head] = seg.words, seg.cwd, seg.shell_cwd, program, edit_args, edits_at, written[0], places[0]
            if (_is_home_folder(places[0]) if len(places) == 1 else any(map(_is_home_folder, places))):
                return KIND_HOME
        elif removed:
            reason = _delete_kind(seg, removed, recursive)
            if reason:
                return reason
    return ""
