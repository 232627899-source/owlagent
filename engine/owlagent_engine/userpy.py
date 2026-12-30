# -*- coding: utf-8 -*-
"""跑命令用哪个 Python（2026-09-27 用户拍板：跑命令默认用本系统自带的 Python，不再是这台电脑自己装的那个）。

为什么：自检一再撞上「这台电脑的 Python 缺库」（xlwt、PIL 没有 JPEG 编码……），本系统自己的运行环境里常常都有；
同事的电脑多半根本没装 Python，跑脚本直接「不是内部或外部命令」。

做法（全在 run_command 交给子进程的环境里；引擎自己一点不变）：
  ① PATH 前面挂上本系统 Python 所在目录与「用户库目录\\Scripts」：命令里写 python / pythonw 就是它；
     python3 / pip / pip3 由用户库目录里的几个小壳转给它（pip＝python -m pip）；
  ② 用户库目录（数据根\\python-env\\py3XX）：pip 装的库都进这里——不动本系统自己要用的库，升级也不会被抹掉；
  macOS / Linux 同一套做法：小壳放在「用户库目录/bin」，python、python3、pip、pip3 都经它们转到本系统自带的 Python
    （新版 macOS 没有 python 命令、python3 是会弹安装框的占位程序；多数 Linux 的系统 Python 不让 pip 装东西）。
  ③ 启动钩子（usersite/sitecustomize.py）：用户库排在本系统的库前面、sys.prefix 指过去（pip 只装、只卸这里的）；
     安装包里的精简版 Python（._pth 隔离起步）再补回「脚本所在目录进查找路径」「认 PYTHONPATH」这两样常规行为。
没削掉什么：要用这台电脑自己装的 Python，写 py（Windows 的 Python 启动器）或它的完整路径（macOS / Linux 如 /usr/bin/python3），照旧能用；缺库回执会点明用的是哪个。
铺不好（数据目录写不进、认不出解释器、钩子载不到）就原样返回——宁可照旧，绝不半截。
"""
import os
import re
import sys

from . import platforminfo

HOOK_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "usersite")
_ENGINE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 小壳：纯 ASCII、CRLF、单行、没有标签跳转（批处理的老坑见 scripts/script-shell-gate.mjs）；解释器路径走环境变量，壳里不写中文路径
_PIP_SHIM = '@"%OWLAGENT_PYENV_PY%" -m pip %*\r\n'
_NT = os.name == "nt"
_BIN = "Scripts" if _NT else "bin"
_SH_PY, _SH_PIP = '#!/bin/sh\nexec "$OWLAGENT_PYENV_PY" "$@"\n', '#!/bin/sh\nexec "$OWLAGENT_PYENV_PY" -m pip "$@"\n'
_FILES = {
    **({
        os.path.join("Scripts", "pip.cmd"): _PIP_SHIM,
        os.path.join("Scripts", "pip3.cmd"): _PIP_SHIM,
        os.path.join("Scripts", "pip3.%d.cmd" % sys.version_info[1]): _PIP_SHIM,
        os.path.join("Scripts", "python3.cmd"): '@"%OWLAGENT_PYENV_PY%" %*\r\n',
    } if _NT else {
        os.path.join("bin", name): body
        for body, names in ((_SH_PY, ("python", "python3", "python3.%d" % sys.version_info[1])), (_SH_PIP, ("pip", "pip3", "pip3.%d" % sys.version_info[1])))
        for name in names
    }),
    # 只给 pip 看：不许 --user 安装（那会装进本系统自己也会加载的用户目录，可能把本系统要用的库顶掉）
    "pyvenv.cfg": "include-system-site-packages = false\n",
}
_READY = set()  # 本进程里已铺好的用户库目录（每个目录只查一次）
# 本系统自带的 Python 没带、也不是 pip 能装的标准模块（安装包里是精简版）
_NOT_PIP = {"tkinter", "_tkinter", "turtle", "turtledemo", "idlelib", "venv", "ensurepip", "lib2to3", "test"}
_MISSING_RE = re.compile(r"No module named ['\"]?([A-Za-z_][A-Za-z0-9_.]*)")
_HEAD_RE = re.compile(r'\s*(?:"([^"]+)"|(\S+))')


def _key(p):
    try:
        return os.path.normcase(os.path.realpath(p))
    except Exception:  # noqa: BLE001
        return os.path.normcase(os.path.abspath(str(p)))


def env_root():
    """用户库目录：数据根\\python-env\\py3XX（数据根与 docimages._media_root 同一优先级；按大版本分开，换了版本不会误载给旧版编译的库）。"""
    raw = (os.environ.get("OWLAGENT_DATA_ROOTS") or "").strip()
    base = next((p.strip() for p in raw.split(os.pathsep) if p.strip()), "") if raw else ""
    base = base or (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or os.path.join(os.path.expanduser("~"), ".owlagent", "app")
    return os.path.join(os.path.abspath(base), "python-env", "py%d%d" % sys.version_info[:2])


def library_dir():
    """pip 装的库放在哪（各系统的 Python 自己认的位置不同）。"""
    if _NT:
        return os.path.join(env_root(), "Lib", "site-packages")
    return os.path.join(env_root(), "lib", "python%d.%d" % sys.version_info[:2], "site-packages")


def interpreter():
    """本系统的 Python（引擎自己用的那个）；pythonw 换成同目录的 python（命令要看得到输出）；认不出＝''。"""
    exe = sys.executable or ""
    if os.path.basename(exe).lower() == "pythonw.exe" and os.path.isfile(os.path.join(os.path.dirname(exe), "python.exe")):
        exe = os.path.join(os.path.dirname(exe), "python.exe")
    return exe if exe and os.path.isfile(exe) else ""


def _lean():
    """本系统的 Python 是不是 ._pth 隔离起步的精简版（安装包里那个）：它不认 PYTHONPATH，钩子只能经引擎目录的入口载入。"""
    return bool(sys.flags.isolated or sys.flags.ignore_environment)


def switched():
    """这台机器上跑命令是否换成了本系统的 Python：认不出解释器、或精简版载不到钩子入口，就不换（照旧）。"""
    if not interpreter():
        return False
    if not _lean():
        return True
    return os.path.isfile(os.path.join(_ENGINE_DIR, "sitecustomize.py")) and any(p and _key(p) == _key(_ENGINE_DIR) for p in sys.path)


def _prepare(root):
    """小壳与 pyvenv.cfg：没有或内容不对才写（每个进程每个目录只查一次）；写不进＝False（调用方照旧不换）。"""
    if root in _READY:
        return True
    try:
        for rel, body in _FILES.items():
            path, data = os.path.join(root, rel), body.encode("ascii")
            script = not _NT and rel.startswith("bin")
            try:
                with open(path, "rb") as f:
                    if f.read() == data and (not script or os.access(path, os.X_OK)):
                        continue
            except OSError:
                pass
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = "%s.%d.tmp" % (path, os.getpid())  # 几个引擎进程可能同时在铺：写好再换上去，别让别人跑到半截的
            with open(tmp, "wb") as f:
                f.write(data)
            if script:
                os.chmod(tmp, 0o755)
            os.replace(tmp, path)
    except OSError:
        return False
    _READY.add(root)
    return True


def command_env(env):
    """run_command 子进程的环境：python / pip 默认是本系统的 Python + 用户库目录（见模块说明）。换不了就原样返回。"""
    if not switched():
        return env
    root = env_root()
    if not _prepare(root):
        return env
    exe = interpreter()
    out = dict(env)
    path = out.get("PATH") or ""
    out["PATH"] = os.pathsep.join([os.path.join(root, _BIN), os.path.dirname(exe)] + ([path] if path else []))
    out.update(OWLAGENT_PYENV=root, OWLAGENT_PYENV_BASE=sys.base_prefix, OWLAGENT_PYENV_VER="%d.%d" % sys.version_info[:2], OWLAGENT_PYENV_PY=exe, OWLAGENT_PYENV_LIB=library_dir())
    out.setdefault("PIP_DISABLE_PIP_VERSION_CHECK", "1")  # 每次 pip 都去问「有没有新版 pip」：多一趟联网、回执里多一段无关提示
    if not _lean():  # 常规 Python（开发环境的 venv）：钩子经 PYTHONPATH 载入；精简版由引擎目录那个入口载入
        pp = out.get("PYTHONPATH") or ""
        out["PYTHONPATH"] = HOOK_DIR + (os.pathsep + pp if pp else "")
    return out


def describe():
    """体检用的一句：跑命令时的 python 是哪个、用户自己用 pip 装了几个库、放在哪。"""
    if not switched():
        return "跑命令时的 python：这台电脑自己装的那个（本系统的 Python 在这里接不上）。"
    sp = library_dir()
    try:
        n = sum(1 for f in os.listdir(sp) if f.endswith(".dist-info"))
    except OSError:
        n = 0
    return ("跑命令时的 python / pip：本系统自带的 Python %d.%d.%d（%s）；pip 装的库进「%s」（现有 %d 个，不动本系统自己的库）；"
            "要用这台电脑自己装的 Python 写%s它的完整路径。" % (sys.version_info[:3] + (interpreter(), sp, n, platforminfo.pick(" py 或", ""))))


def _segments(cmd):
    """按连写符（&&、||、&、|，外加 ;；macOS / Linux 还有换行）把命令切成几段，引号里的不切（2026-09-27 本机自检 F-08：
    「pip uninstall … && python -c …」只看开头那段，缺库的说明就出不来）。"""
    out, cur, quoted, i, s = [], [], "", 0, cmd or ""
    quotes, breaks = ('"', "&|;") if _NT else ("\"'", "&|;\n")  # cmd 里单引号只是普通字符
    while i < len(s):
        c = s[i]
        if c in quotes and quoted in ("", c):
            quoted = "" if quoted else c
        elif not quoted and c in breaks:
            out.append("".join(cur))
            cur = []
            i += 2 if s[i:i + 2] in ("&&", "||") else 1
            continue
        cur.append(c)
        i += 1
    out.append("".join(cur))
    return [x.strip() for x in out if x.strip()]


def _runs(cmd, env):
    """命令里每一段是谁在跑 → [(类别 python/py/pip, 写法, 解析到的完整路径, 是不是本系统那个, 这一段原文)]；只收这三类开头的段。"""
    import shutil

    mine = {_key(os.path.dirname(interpreter() or sys.executable)), _key(os.path.join(env_root(), _BIN))}
    runs = []
    for seg in _segments(cmd):
        m = _HEAD_RE.match(seg)
        tok = (m.group(1) or m.group(2)) if m else ""
        stem = re.split(r"[\\/]", tok)[-1].lower()
        stem = re.sub(r"\.(exe|cmd|bat)$", "", stem)
        kind = "pip" if re.fullmatch(r"pip(3(\.\d+)?)?", stem) else stem if stem in ("python", "python3", "pythonw", "py") else ""
        if not kind and not _NT and re.fullmatch(r"python3\.\d+", stem):
            kind = "python3"
        if not kind:
            continue
        full = os.path.abspath(tok) if os.path.dirname(tok) else (shutil.which(tok, path=(env or {}).get("PATH")) or "")
        runs.append((kind, tok, full, bool(full) and _key(os.path.dirname(full)) in mine, seg))
    return runs


def _command_python(cmd, env):
    """命令里（按连写符切开后）最后一段跑 Python 的 → (写法, 解析到的完整路径, 是不是本系统那个)；没有＝None。
    取最后一段：「pip … && python …」这种连写，缺库的报错出在后面那段。"""
    who = next((r for r in reversed(_runs(cmd, env)) if r[0] != "pip"), None)
    return (who[1], who[2], who[3]) if who else None


def _engine_has(mod):
    """本系统的 Python 里有没有这个库（不算引擎自己源码根下的包——用户命令里本来就 import 不到它们）。"""
    import importlib.util

    try:
        spec = importlib.util.find_spec(mod)
    except (ImportError, ValueError):
        return False
    if spec is None:
        return False
    locs = list(spec.submodule_search_locations or [])
    loc = locs[0] if locs else (spec.origin or "")
    return not (loc and os.path.isabs(loc) and _key(os.path.dirname(loc)) == _key(_ENGINE_DIR))


def _mac_stub(path):
    """macOS 的 /usr/bin/python3 在没装命令行开发工具时只是个占位程序，一跑就弹安装框，不能指给用户。"""
    return sys.platform == "darwin" and path == "/usr/bin/python3" and not any(
        os.path.exists(p) for p in ("/Library/Developer/CommandLineTools/usr/bin/python3", "/Applications/Xcode.app/Contents/Developer/usr/bin/python3"))


def _other_python():
    """这台电脑自己装的 Python（给「本系统的没有这个模块」指路）：有 py 启动器就说 py，否则 PATH 上第一个不是应用商店占位的 python。"""
    import shutil

    if _NT and shutil.which("py"):
        return "py"
    mine = _key(os.path.dirname(interpreter() or sys.executable))
    if not _NT:
        for d in dict.fromkeys((os.environ.get("PATH") or "").split(os.pathsep) + ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]):
            p = os.path.join(d, "python3") if d.strip() else ""
            if p and os.access(p, os.X_OK) and _key(d) != mine and _key(d) != _key(os.path.join(env_root(), _BIN)) and not _mac_stub(p):
                return p
        return ""
    for d in (os.environ.get("PATH") or "").split(os.pathsep):
        p = os.path.join(d, "python.exe") if d.strip() else ""
        if p and os.path.isfile(p) and "windowsapps" not in p.lower() and _key(d) != mine:
            return p
    return ""


def python_notes(cmd, out, err, env=None, code=1):
    """跑命令回执里关于 Python 的人话 → [(给模型的一句, 给用户终端卡的一句)]；没认出＝空（回执逐字节照旧）。"""
    text = "%s\n%s" % (out or "", err or "")
    notes = []
    if "outside environment" in text and re.search(r"\buninstall\b", cmd or "", re.I):  # pip 卸本系统的库：退出码是 0，得点破
        notes.append(("（本系统自己运行要用的库卸不掉，是有意的（输出里的 outside environment 就是这个）；你自己用 pip 装的库在「%s」，那些才能卸。）"
                      % library_dir(), "这是本系统自己要用的库，不能卸；只能卸你自己装的"))
    if not code:  # 装成了：写明装到了哪（2026-09-27 本机自检 F-19：只有体检写了、回执本身没有）
        if "Successfully installed" in text and any(
                r[3] and (r[0] == "pip" or re.search(r"-m\s+pip\b", r[4])) and re.search(r"\binstall\b", r[4])
                and not re.search(r"\s(--target|-t|--prefix|--root|--user)\b", r[4]) for r in _runs(cmd, env)):
            notes.append(("（装进了你自己的 Python 库目录「%s」：不动本系统自己的库，本系统的 python 马上就能 import。）"
                          % library_dir(), "装进了你自己的库目录，不动本系统"))
        return notes
    if "Can not perform a '--user' install" in text:
        notes.append(("（本系统的 Python 不接受 --user 安装（那会装进本系统自己也会加载的目录）：去掉 --user 再装——库会装进你自己的库目录，照样能用、不动本系统。）",
                      "本系统的 Python 不接受 --user，去掉它再装"))
    m = _MISSING_RE.search(text)
    if not m:
        return notes
    mod = m.group(1).split(".")[0]
    who = _command_python(cmd, env)
    if who and who[2] and mod in _NOT_PIP:
        other = _other_python()
        notes.append(("（本系统自带的 Python 是精简版，没有 %s，它也不是 pip 能装的库%s。%s）" % (
            mod, "——只是装库的话直接 pip install，会装进你自己的库目录" if mod in ("venv", "ensurepip") else "",
            ("要用它就改用这台电脑自己装的 Python：" + ("py 开头" if other == "py" else "「%s」" % other)) if other else "这台电脑上没找到别的 Python，要用它得先装一个"),
            "本系统自带的 Python 没有这个模块，要换这台电脑自己装的 Python"))
    elif who and who[2]:
        notes.append(("（这条命令用的是本系统自带的 Python「%s」，它还没装 %s——先 pip install（包名可能和 import 的名字不同：PIL→pillow、cv2→opencv-python、docx→python-docx、yaml→pyyaml），"
                      "会装进你自己的库目录「%s」、不动本系统，装完再跑。）" % (interpreter() or who[1], mod, library_dir()),
                      "本系统的 Python 还没装这个库，pip install 装上再跑"))
    elif _engine_has(mod):
        notes.append(("（本系统自带的 Python「%s」里就有 %s：%s）" % (interpreter() or sys.executable, mod,
                      ("这条命令用的是这台电脑上的「%s」——命令开头直接写 python（不带路径%s）就是本系统的。" % (who[1] or who[0], platforminfo.pick("、不用 py", ""))) if who
                      else "这条命令不是经 python 跑的，用的可能是这台电脑上别的 Python——改成 python 脚本.py / python -m 模块 的写法就会用本系统的。"),
                      "本系统自带的 Python 里有这个库，直接写 python 就用它"))
    elif who:
        notes.append(("（这条命令用的 python 是这台电脑上的「%s」，它缺 %s——先装上再跑，或改用本系统自带的（命令开头直接写 python）。）" % (who[1] or who[0], mod),
                      "这个 python 缺这个库，先装上再跑"))
    return notes
