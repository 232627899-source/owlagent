"""篇18 安全护栏地基（第七节·高能力的命门）。

本模块是"终端 / 代码 / 文件 / 控制电脑 / 浏览器"等执行类能力的**共用安全闸**：任何要碰文件系统、
跑命令的工具，动手前都必须先过这里。**先把护栏建好、测透，再在其上接具体能力**（净室·篇18 §7）。

三道闸：
 ① 路径锚定受管根（§4.3 / §7.3）：文件操作只允许落在"受管根"内；相对路径相对受管根、绝对路径必须落在根内；
    解析后再校验、**防目录穿越（../ 逃逸）**。受管根**可移植**（环境变量 / 应用数据位置，绝不写死绝对路径）。
 ② 敏感文件黑名单（§7.3 / §7.4）：密钥 / 凭据 / 系统要害一律拒绝读写（即便落在受管根内也拒）。
 ③ 灾难操作识别（§7.1）：递归删根、格式化磁盘、裸写磁盘设备、关机重启、fork 炸弹等——**任何模式都直接拒绝**。

设计为**纯函数 + 易测**：不依赖网络 / 模型，便于脱机把每条红线验透。
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import stat
import sys
import threading
from dataclasses import dataclass
from types import MappingProxyType
from pathlib import Path

from .pathfold import fold

# OwlAgent 自己建的系统文件夹（2026-09-23·自检方案 WS-01）：改前留底、删前挪进来的旧文件、搜索的完整结果、任务记录——
#   搜索 / 列目录 / 家底清单默认略过（旧版本和副本混进结果只会误导），回执如实点名略过了哪些，带 include_system=true 照样看。
SYSTEM_DIRS = frozenset({"版本备份", "_回收站", "_搜索结果", "_系统记录"})
SEARCH_RESULTS_DIR = "_搜索结果"
# 任务计划存档、办公类任务的进展档案（2026-09-23 自检 B3）：机器自己记的账，收进这里、不和用户的文件摆在一起。
SYSTEM_RECORD_DIR = "_系统记录"
# 内容类遍历（整夹读 / 速览 / 批量整理成知识库）碰到系统文件夹里的文件：**照旧走进去数**——续读断点按遍历序数，
#   不进去数，升级前没做完的任务接着做时就对不上位置、会漏文件——只是不读内容，如实计进这条略过原因。
SYSTEM_SKIP_REASON = "系统文件夹里的旧版本/回收站/搜索结果/任务记录"

# ★ 这台电脑上没有的盘 → 直接按系统盘同样的位置办（2026-09-26 用户：用户电脑或云服务器可能只有 C 盘——路径照别的电脑
#   写成了 D 盘时，不是报错了事、而是**直接写进 C 盘同样的位置**，回执写明）。读 / 写两道闸都认这条：写进 C 盘的东西，
#   拿原来那个 D 盘路径也读得到、改得到。**删除不认**（resolve_in_root(keep_drive=True)）：删东西绝不替换盘符，免得误删 C 盘上同名的东西。
#   只管 Windows 带盘符的绝对路径；这台电脑本就有这个盘 / 相对路径 / 别的系统 → 原样不动。换过的记在本线程，run_tool 收尾接进回执。
_DRIVE_REMAP = threading.local()


def system_drive() -> str:
    """系统盘（Windows 的 SystemDrive，一般是 C:）。"""
    return (os.environ.get("SystemDrive") or "C:").rstrip("\\/") or "C:"


def missing_drive(path) -> str:
    """路径的盘符这台电脑上没有（或没接上）→ 回盘符字母（如「D」）；有这个盘 / 不带盘符 / 不是 Windows → ""。"""
    if os.name != "nt" or not isinstance(path, str):
        return ""
    m = re.match(r"\s*([a-zA-Z]):(?:[\\/]|$)", path)
    if not m or (m.group(1).upper() + ":") == system_drive()[:2].upper():
        return ""
    try:
        return "" if os.path.exists(m.group(1) + ":\\") else m.group(1).upper()
    except Exception:  # noqa: BLE001 查不了就当有、照原样走
        return ""


def remap_missing_drive(path):
    """盘符这台电脑上没有 → 换成系统盘同样的位置（D:\\项目\\a.txt → C:\\项目\\a.txt）并记一笔；其余原样返回。"""
    d = missing_drive(path)
    if not d:
        return path
    s = path.strip()
    new = system_drive() + (s[2:] or "\\")
    items = getattr(_DRIVE_REMAP, "items", None)
    if items is None:
        items = _DRIVE_REMAP.items = []
    if (s, new) not in items:
        items.append((s, new))
    return new


def drain_drive_remap_note(read=False, missing=False) -> str:
    """取走本线程记下的盘符替换，拼成一句（没换过＝空串）。写类接在回执末尾：「已直接按 C 盘同样的位置办」。
    读类（read=True）放在回执开头、用读的口吻（2026-09-27 云端自检 F-15：读文件时这句挂在末尾、又是写文件的口吻，模型和用户都没看出
    盘符换过）：找不到（missing）说「那里也没有」，读到了提醒「可能不是原来那台电脑上的那份」。"""
    items = getattr(_DRIVE_REMAP, "items", None) or []
    _DRIVE_REMAP.items = []
    if not items:
        return ""
    letters = "、".join(sorted({a[0].upper() for a, _b in items}))
    pairs = "；".join("「%s」→「%s」" % (a, b) for a, b in items[:5]) + ("…" if len(items) > 5 else "")
    head, sysl = "（这台电脑上没有 %s 盘（或没接上），" % letters, system_drive()[:1].upper()
    if read and missing:
        return head + "已按 %s 盘同样的位置找：%s——那里也没有。）" % (sysl, pairs)
    if read:
        return head + "下面读的是 %s 盘同样位置的：%s——可能不是原来那台电脑上的那份。）" % (sysl, pairs)
    return "\n\n" + head + "已直接按 %s 盘同样的位置办：%s）" % (sysl, pairs)


def missing_drive_delete_hint(path) -> str:
    """删除找不到、且盘符这台电脑上没有时的一句说明（删除不替换盘符；C 盘同样的位置真有东西就点出来）。"""
    d = missing_drive(path)
    if not d:
        return ""
    alt = system_drive() + (path.strip()[2:] or "\\")
    there = os.path.exists(alt)
    return ("——这台电脑上没有 %s 盘；删除不会替换盘符（免得误删 %s 盘上同名的东西）" % (d, system_drive()[:1].upper())
            + ("。%s 盘同样的位置有「%s」，要删的是它就用这个路径再说一次" % (system_drive()[:1].upper(), alt) if there else ""))


def under_system_dir(dirpath, root) -> bool:
    """dirpath 是否在 root 下面某个系统文件夹里。root 自己就叫这个名字不算——路径直接指到那里＝用户明说要看。"""
    try:
        rel = os.path.relpath(str(dirpath), str(root))
    except ValueError:
        return False
    if rel in (".", "") or rel.startswith(".."):
        return False
    return any(part in SYSTEM_DIRS for part in Path(rel).parts)


# 旧版把搜索结果直接落在受管根（搜索结果_<词>_<年月日>_<时分秒>_<4 位随机>.md）：搜索时跳过它们，免得旧结果被当成命中。
OLD_SEARCH_RESULT_RE = re.compile(r"^搜索结果_.+_\d{8}_\d{6}_[0-9a-f]{4}\.md$")


def wants_system(args) -> bool:
    """工具参数 include_system 是否打开（True / \"true\" / 1 都认）。"""
    return str((args or {}).get("include_system") or "").strip().lower() in ("1", "true", "yes", "on")


def fit_name(name, extra="") -> str:
    """文件名加上 extra（备份、临时、回收站的前后缀）之后还放不放得下：macOS / Linux 单个文件名最多 255 字节，中文一个字占 3 字节，
    八十来个字的标题自己写得进去、再加后缀就写不进了。放不下就截短主名、补一小段指纹防撞名，扩展名留着；放得下和 Windows 原样返回。"""
    room = 255 - len(extra.encode("utf-8"))
    raw = name.encode("utf-8", "surrogateescape")
    if os.name == "nt" or len(raw) <= room:
        return name
    stem, ext = os.path.splitext(name)
    if len(ext.encode("utf-8", "surrogateescape")) > 20:
        stem, ext = name, ""
    mark = "~" + hashlib.sha1(raw).hexdigest()[:8]
    room -= len((mark + ext).encode("utf-8", "surrogateescape"))
    return stem.encode("utf-8", "surrogateescape")[:max(1, room)].decode("utf-8", "ignore") + mark + ext


class FileRefusal(str):
    """文件操作未获许可或缺少必要条件。直接调用仍返回文字，流程不得重试或记为成功。"""


class FileFailure(str):
    """实际 I/O 失败的文字回执，可由流程按原有策略重试。"""


class SafetyError(PermissionError):
    """护栏拦截（越界 / 敏感 / 灾难操作）。消息一律给人话，供上层**如实**回报用户（绝不糊弄）。"""


class PathUnusable(SafetyError):
    """不是不让碰，是这个路径在这台电脑上用不了（别的系统的写法、设备 / 管道）。"""


def managed_root_as_set() -> Path:
    """受管根照设置里写的样子，**不解开链接**（取值规则见 managed_root）。要认出「工作目录本身就是个链接」时用。"""
    env = (os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
    if env:
        return Path(env).expanduser()
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or str(Path.home() / ".owlagent" / "app")
    return (Path(base) / "workspace").expanduser()


def managed_root() -> Path:
    """受管根：文件操作只允许落在它下面（路径锚定、可移植）。取值优先级：
      ① 环境变量 OWLAGENT_FS_ROOT（用户 / 部署显式指定要操作的目录）；
      ② 应用数据根 OWLAGENT_APP_DATA 下的 workspace；
      ③ 兜底：用户主目录下 .owlagent/app/workspace。
    **绝不写死绝对路径**（净室铁律）。目录不存在则尽量创建。"""
    root = managed_root_as_set().resolve()
    try:
        root.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return root


def expand_home(path):
    """开头的 ~ 换成用户主目录（~/Desktop/a.txt）。原先不认：会在工作区里建一个名叫「~」的文件夹，还回「写好了」，用户在桌面上找不到。
    只认「~」和「~/」；「~别人」不猜。工作区里真有个叫 ~ 的文件夹，写 ./~ 就到。"""
    s = path.strip()
    if s == "~" or s[:2] in (("~/", "~\\") if os.name == "nt" else ("~/",)):
        return os.path.join(os.path.expanduser("~"), s[2:].lstrip("/\\")) if s[2:] else os.path.expanduser("~")
    return path


_WINDOWS_PATH = re.compile(r"\s*(?:[A-Za-z]:(?:[\\/]|$)|\\\\[^\\/]+[\\/])")


def reject_foreign_path(path):
    """macOS / Linux 上收到 Windows 写法的路径（D:\\项目、\\\\主机\\共享）→ 说清楚再停下。
    不拦的话它只是一个带反斜杠的普通文件名，会在工作区里造出一个「D:\\项目\\a.txt」，还回「写好了」。"""
    if os.name != "nt" and isinstance(path, str) and _WINDOWS_PATH.match(path):
        from . import platforminfo

        raise PathUnusable(f"「{path.strip()}」是 Windows 的路径写法，这台电脑是 {platforminfo.os_name()}，没有盘符和 \\\\主机 这种路径。"
                          f"请换成这台电脑上的位置，例如 {platforminfo.path_example()}；不确定在哪就先列目录看看。")


def literal_path_exists(path) -> bool:
    """按工具同一套解析（~ 是主目录、没有的盘符按系统盘同位置、相对路径落受管根）看这个路径原样是否已存在；认不出一律当不存在、绝不抛。"""
    try:
        cand = Path(remap_missing_drive(expand_home(str(path))).strip())
        return (cand if cand.is_absolute() else managed_root() / cand).exists()
    except Exception:  # noqa: BLE001
        return False


# 敏感路径片段：密钥 / 凭据 / 系统要害——任何模式都不读不写。比对前统一把反斜杠换成 /、忽略大小写。
# ★ 两端唯一真源（T102）：清单落在同目录 sensitive_paths.json，后端 core/path-guard.ts 读同一份编译——
#   从此「改一处先摸全链」由文件本身保证，不会再出现「引擎补了后端没补」的漏判缝。
#   下面的 _SENSITIVE_FALLBACK 是**同内容兜底**：json 读不到 / 坏了绝不让红线消失（fail-safe），
#   与 json 是否一致由门禁 TestSensitiveSourceOfTruth 逐条钉死。
# 逐条注释（与 json 里 patterns 的顺序一一对应）：保险库密钥 / 模型配置(含解密后真 key) / .env 家族 /
#   SSH 私钥(含搬出 .ssh/ 的 id_ecdsa) / 证书私钥 / 各类凭据目录 / Azure·GitHub CLI 令牌 / s3cmd·boto /
#   包管理·git·netrc / PostgreSQL·MySQL 口令文件 / k8s·GPG / Web 口令散列 / PuTTY·PyPI·Docker /
#   浏览器口令与 cookie 库 / *nix 系统账户 / Windows 系统目录与回收站 / 通用 *.token /
#   macOS 钥匙串·Safari 与 Chromium 系 cookie·短信库·本机账户库 / Linux 账户与主机密钥·密钥环·pass·gcloud /
#   进程的环境变量与内存（/proc/<pid>/environ 里就有引擎自己的内部令牌）、内核内存设备 /
#   Windows 上换了位置或名字的同一批：PowerShell 命令历史、_netrc、GitHub CLI、pgpass、gcloud。
# 清单里的 _history 那一段是命令历史：随手敲过的口令、令牌都留在里面
_SENSITIVE_FALLBACK = (
    r"\.vault-key|/models\.json|(?:^|/)\.env(?:\.[^/]*)?$|(?:^|/)\.ssh(?:/|$)|id_rsa|id_ed25519"
    r"|id_ecdsa|id_dsa|\.pem$|\.pfx$|\.p12$|(?:^|/)[^/]*\.key$|/secrets?(?:/|$)|credential"
    r"|/\.aws(?:/|$)|(?:^|/)\.azure(?:/|$)|(?:^|/)\.config/gh(?:/|$)|(?:^|/)\.s3cfg$|(?:^|/)\.boto$"
    r"|/\.npmrc$|/\.git-credentials$|/\.netrc$|(?:^|/)\.pgpass$|(?:^|/)\.my\.cnf$|/\.kube/config"
    r"|/\.(?:zsh|bash|sh|python|node_repl|psql|mysql|redis|sqlite)_history$|/\.local/share/fish/fish_history$"
    r"|(?:^|/)\.gnupg(?:/|$)|(?:^|/)secring\.gpg$|(?:^|/)\.htpasswd$|\.ppk$|(?:^|/)\.pypirc$"
    r"|/\.docker/config\.json$|(?:^|/)\.dockercfg$|/cookies\.sqlite|/login\s*data|/key[0-9]\.db"
    r"|/logins\.json|/etc/(?:passwd|shadow|sudoers)|/windows/system32|/windows/syswow64"
    r"|/\$recycle\.bin|\.token$"
    r"|/library/keychains(?:/|$)|\.keychain(?:-db)?$|\.binarycookies$"
    r"|/(?:default|guest profile|profile [0-9]+|network)/cookies(?:-journal)?$|/library/messages/chat\.db"
    r"|/var/db/dslocal(?:/|$)|/etc/(?:master\.passwd|gshadow|security/opasswd|krb5\.keytab)"
    r"|/etc/ssh/ssh_host_[^/]*_key$|/\.local/share/(?:keyrings|kwalletd)(?:/|$)|(?:^|/)\.password-store(?:/|$)"
    r"|(?:^|/)\.config/gcloud(?:/|$)|(?:^|/)proc/(?:self|thread-self|[0-9]+)/(?:task/[0-9]+/)?(?:environ|mem)$"
    r"|/proc/kcore$|/dev/(?:mem|kmem)$"
    r"|/psreadline/[^/]*_history\.txt$|/_netrc$|/github cli/hosts\.yml$|/postgresql/pgpass\.conf$|/appdata/roaming/gcloud(?:/|$)"
)
# 系统目录 / root 主目录 / 登录启动项（macOS、Linux 一份，Windows 一份）几份写红线的兜底（与 json 同内容·门禁钉死）。
_SYSTEM_WRITE_FALLBACK = (
    r"^[a-z]:/windows(?:/|$)|^[a-z]:/program files(?: \(x86\))?(?:/|$)"
    r"|^[a-z]:/programdata/microsoft/windows/start menu/programs/startup(?:/|$)"
    r"|^/(?:private/)?(?:system|usr|bin|sbin|lib|lib32|lib64|libx32|boot|proc|sys|dev|etc)(?:/|$)"
    r"|^/(?:private/)?var/(?:db|at|root|spool/(?:cron|at)|lib/(?:dpkg|rpm|systemd|pacman))(?:/|$)"
    r"|^/run/(?:systemd|udev)(?:/|$)"
    r"|^/library/(?:system|extensions|systemextensions|launchdaemons|launchagents|startupitems|keychains|privilegedhelpertools|security|frameworks|directoryservices|managed preferences|preferences/systemconfiguration)(?:/|$)"
)
_ROOT_HOME_FALLBACK = r"^/root(?:/|$)"
_STARTUP_FALLBACK = (
    r"/library/(?:launchagents|launchdaemons)(?:/|$)|/\.config/(?:autostart|systemd/user|environment\.d)(?:/|$)"
    r"|/\.(?:zshrc|zprofile|zshenv|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|xprofile|xinitrc|xsessionrc|pam_environment)$"
    r"|/\.config/fish/(?:config\.fish$|conf\.d/)|/\.config/powershell/(?:[^/]*_)?profile\.ps1$"
)
_WINDOWS_STARTUP_FALLBACK = (
    r"/(?:start menu|startm~[0-9])/programs/startup(?:/|$)"
    r"|/(?:my documents|documents|我的文档|文档)/(?:windows)?powershell/(?:[^/]*_)?profile\.ps1$"
)
# 数据根里的**库文件**兜底清单（与 json 的 dataRootFiles 同内容·门禁钉死）。
_DATA_ROOT_FILES_FALLBACK = [
    "initial-admin-password.txt", "users.json", "sessions.json", "login-locks.json",
    "gateway-access.json", "proxy-config.json", "vpn-config.json", "backend-guard.json",
    "channels.json", "bigdata.json", "apiservice.json", "mcp.json", "browser-internal-token",
]
_SENSITIVE_SPEC_FILE = Path(__file__).with_name("sensitive_paths.json")


def _load_sensitive_spec():
    """读两端真源。任何异常 → 回落内置兜底（红线绝不因文件缺失而消失）。"""
    try:
        with open(_SENSITIVE_SPEC_FILE, "r", encoding="utf-8") as fh:
            spec = json.load(fh)
        pats = [str(p) for p in (spec.get("patterns") or []) if str(p).strip()]
        files = [str(f) for f in (spec.get("dataRootFiles") or []) if str(f).strip()]
        if not pats:
            raise ValueError("patterns 为空")
        enabled = spec.get("dataRootFilesEnabled")
        extra = ["|".join(str(p) for p in (spec.get(key) or []) if str(p).strip()) or fallback for key, fallback in _WRITE_SPECS]
        return "|".join(pats), (files or _DATA_ROOT_FILES_FALLBACK), (True if enabled is None else bool(enabled)), extra
    except Exception:  # noqa: BLE001 真源读不到＝退回兜底，绝不放行
        return _SENSITIVE_FALLBACK, list(_DATA_ROOT_FILES_FALLBACK), True, [fallback for _key, fallback in _WRITE_SPECS]


_WRITE_SPECS = (("systemWritePatterns", _SYSTEM_WRITE_FALLBACK), ("rootHomePatterns", _ROOT_HOME_FALLBACK), ("startupPatterns", _STARTUP_FALLBACK),
                ("windowsStartupPatterns", _WINDOWS_STARTUP_FALLBACK))
_SENSITIVE_SRC, _DATA_ROOT_FILES, _DATA_ROOT_FILES_ENABLED, _WRITE_SRCS = _load_sensitive_spec()
_SENSITIVE = re.compile("(?:" + _SENSITIVE_SRC + ")", re.I)


def _data_roots():
    """本机数据根清单（用于「数据根里的库文件」判定）。取值优先级——
      ① OWLAGENT_DATA_ROOTS（后端 engineSpawnConfig 显式下发·分隔符 os.pathsep·便携/云端布局也准）；
      ② OWLAGENT_APP_DATA（单根）；
      ③ 兜底 ~/.owlagent/app。**绝不写死绝对路径**（净室铁律）。"""
    raw = (os.environ.get("OWLAGENT_DATA_ROOTS") or "").strip()
    cands = [p for p in raw.split(os.pathsep) if p.strip()] if raw else []
    if not cands:
        one = (os.environ.get("OWLAGENT_APP_DATA") or "").strip()
        cands = [one] if one else [str(Path.home() / ".owlagent" / "app")]
    out = []
    for c in cands:
        try:
            out.append(_dir_key(c))
        except Exception:  # noqa: BLE001 单个根解析不了不连累其它根
            pass
    return out


def _dir_key(p) -> str:
    """目录比对键：绝对化 + realpath（解软链）+ 统一正斜杠 + 去尾斜杠 + 小写。
    与后端 path-guard.isSensitiveDataRootFile 同一把尺（两端逐条相等由门禁钉死）。"""
    try:
        real = os.path.realpath(os.path.abspath(str(p)))
    except Exception:  # noqa: BLE001
        real = os.path.abspath(str(p))
    return fold(real.replace("\\", "/").rstrip("/"))


def is_sensitive_data_root(path, data_root=None) -> bool:
    """产品数据根里的**库文件**（账号库 / 会话库 / 令牌 / 代理与网络凭据 / 渠道密钥…）——
    按「文件名相等 **且** 所在目录就是数据根」拦，只认数据根的**直接子文件**：
    用户自己项目里的同名文件（D:/proj/users.json）与数据根**子目录**里的同名文件都绝不误伤。
    data_root 省略＝按 _data_roots() 从环境推断；json 里 dataRootFilesEnabled=false ＝整层关闭。"""
    if not _DATA_ROOT_FILES_ENABLED:
        return False
    # 快路（2026-09-27 自检深挖：搜文件时每个文件都先开句柄解一次真实路径，桌面几十万个文件多花一分多钟）：
    #   解真实路径只会因三种情况改掉「最后那个名字」——它本身是软链、它是 8.3 短名（带 ~）、或它本来就叫那几个库文件名。
    #   三种都不是，解开也还是这个名字，不可能是数据根里的库文件，直接放过；三种之一照旧走下面的完整判定（防线一点不松）。
    try:
        _nm = os.path.basename(str(path))
        if fold(_nm) not in {f.lower() for f in _DATA_ROOT_FILES} and "~" not in _nm and not os.path.islink(str(path)):
            return False
    except Exception:  # noqa: BLE001 快路出岔子就走完整判定
        pass
    # 先 realpath：软链 / .. 逃逸都解开再判——否则「在自己目录里做个软链指向 <数据根>/users.json」就绕过去了。
    try:
        full = os.path.realpath(os.path.abspath(str(path)))
    except Exception:  # noqa: BLE001
        return False
    if fold(os.path.basename(full)) not in [f.lower() for f in _DATA_ROOT_FILES]:
        return False
    try:
        parent = _dir_key(os.path.dirname(full))
    except Exception:  # noqa: BLE001
        return False
    roots = [_dir_key(data_root)] if data_root else _data_roots()
    return parent in roots


def _names_secret(path) -> bool:
    """路径的写法命中敏感清单没有（is_sensitive 与 sensitive_marker 共用，别处不要直接拿正则去比）。
    先折叠再比：macOS 上 .ßh 打开的就是 .ssh、.conﬁg 就是 .config，不折叠就认不出。后端 path-guard.ts 同一个口径。"""
    return bool(_SENSITIVE.search(fold(path).replace("\\", "/")))


def is_sensitive(path) -> bool:
    """该路径是否命中敏感黑名单（密钥 / 凭据 / 系统要害 / 产品数据根里的库文件）。

    并进本函数（而不是只在 resolve_* 处加）是刻意的：is_sensitive 还被 fileread / filewrite /
    batchextract / 微信资料整理等六处直接调用（列目录 / 批量抽取时**跳过**敏感文件）——
    并进来＝那六处一次到位，符合「同一逻辑只留一处真源」；分开写就等着漏。"""
    return _names_secret(path) or is_sensitive_data_root(path)


# 命令行里「点名」的敏感文件（2026-09-23 自检 B5）：读文件 / 搜索 / 整夹读三条路早就绕开敏感文件，唯独跑命令这条——
#   编程计划挂着时命令免确认直跑（用户 2026-07-31 明令），`type .token`、`cat .env` 就能把密钥原文带进对话。
#   这里认出命令点名的、**真实存在**的敏感文件，交给 cmdtools 处置：产品自己的凭据（在数据根里）任何情况都不跑，
#   别的敏感文件（用户项目里的 .env / 私钥…）不再免确认、要人当场点头。
#   只认真实存在的文件——`git config credential.helper` 这类只是字面带 credential 的命令一个不误伤；
#   **尽力而为、不是沙箱**：代码里拼出来的路径（open('.to'+'ken')）静态看不出，这里专堵最直白、也最可能顺手发生的那种。
_CMD_TOKEN = re.compile(r'"([^"]*)"|\'([^\']*)\'|([^\s"\']+)')
_CMD_TOKEN_EDGE = "<>|&;(),{}[]"
_PS_ENV = re.compile(r"\$env:([A-Za-z_][A-Za-z0-9_]*)", re.I)
_GLOB_CAP = 200  # 每个通配最多核对多少个文件（type *.token 之类）


def _command_tokens(command):
    out = []
    for match in _CMD_TOKEN.finditer(command or ""):
        token = next(g for g in match.groups() if g is not None).strip(_CMD_TOKEN_EDGE)
        if token:
            out.append(token)
    return out


def sensitive_marker(dir_path):
    """列目录时「这一项是不是凭据 / 密钥」的快判（只为显示🔒，**不是安全闸**——真正的读写红线仍是 is_sensitive）。
    与 is_sensitive 同一把尺，只是数据根那层按「这个目录就是数据根」一次判好，免得几百项每项都解一遍真实路径。"""
    try:
        in_root = _DATA_ROOT_FILES_ENABLED and _dir_key(dir_path) in _data_roots()
    except Exception:  # noqa: BLE001
        in_root = False
    names = {f.lower() for f in _DATA_ROOT_FILES}

    def check(p) -> bool:
        return _names_secret(p) or (in_root and fold(Path(p).name) in names)

    return check


def _in_data_root(path) -> bool:
    """该路径是否落在产品数据根里（任意深度）。"""
    try:
        key = _dir_key(path)
    except Exception:  # noqa: BLE001
        return False
    return any(key == r or key.startswith(r + "/") for r in _data_roots())


def _loose_tokens(command, bases=()):
    """命令里所有可能是文件名的词，两种切法取并集（bases＝命令可能在哪些目录里跑，$PWD、$(pwd) 按它们各算一遍）：
      ① 按空白和引号切，没加引号的再按连接符断开——「type .env&ver」「cat .env|head」「cat .env>out.txt」里文件名后面紧贴着符号，
         原先切不开就认不出，凭据文件照读不误；
      ② 按 shell 的规矩拆（反斜杠转义、引号拼接 .e''nv、花括号 .{env,x}、sh -c 套着的），见 shellscan。"""
    from . import shellscan

    seen, out = set(), []

    def add(tok):
        if tok and len(tok) <= 1024 and tok not in seen:
            seen.add(tok)
            out.append(tok)

    for m in _CMD_TOKEN.finditer(command or ""):
        tok = next(g for g in m.groups() if g is not None)
        add(tok.strip(_CMD_TOKEN_EDGE))
        if m.group(3) is not None:
            for part in shellscan.split_glued(tok):
                add(part.strip(_CMD_TOKEN_EDGE))
    for base in bases or (None,):
        for tok in shellscan.words_of(command, base):
            add(tok)
    return out


_PWD_REF = re.compile(r"\$(?:PWD\b|\{PWD\})")


def _cmd_path_candidates(command, bases=()):
    """把命令拆成「可能是路径」的词：去引号、去两头的 shell 标点、--x=值 取值、展开 ~ 与环境变量（只为判断，不回显）。"""
    out = []
    tokens = []
    for tok in _loose_tokens(command, bases):   # $PWD 是命令的目录，不是引擎进程的：换成那几个目录，绝不拿引擎自己的环境变量去填
        tokens += [_PWD_REF.sub(lambda _m, b=b: b, tok) for b in bases] if _PWD_REF.search(tok) else [tok]
    for tok in tokens:
        for t in {tok, tok.rsplit("=", 1)[-1]} if "=" in tok else {tok}:
            t = _PS_ENV.sub(lambda mm: os.environ.get(mm.group(1), mm.group(0)), t)
            t = os.path.expanduser(os.path.expandvars(t))
            for t in {t, t.strip(_CMD_TOKEN_EDGE)}:
                if t and not t.startswith("-"):
                    out.append(t)
    return out


def _glob_hidden(pattern):
    """通配展开，连点开头的隐藏文件也认（cmd 的 `type *.token` 会读到 .token，Python 自带的 glob 却跳过它）。"""
    import fnmatch
    import glob as _glob

    try:
        d, name = os.path.split(pattern)
        if any(ch in d for ch in "*?["):
            return _glob.glob(pattern)[:_GLOB_CAP]
        names = os.listdir(d or ".")
    except (OSError, ValueError, TypeError):
        return []
    return [os.path.join(d, n) for n in names if fnmatch.fnmatch(fold(n), fold(name))][:_GLOB_CAP]


def sensitive_files_in_command(command, bases=()):
    """命令点名了哪些真实存在的敏感文件 / 目录。返回 [(路径, 是否产品自己的凭据)]，没有就空列表。
    bases＝相对路径的起点（命令的工作目录等）；命令里出现的已存在目录也当起点（`cd 某目录 && type .token`）。"""
    starts = [str(b) for b in bases if b]
    cands = _cmd_path_candidates(command, tuple(starts))
    for c in cands:
        if any(ch in c for ch in "*?["):
            continue
        for b in [""] + starts:
            try:
                d = os.path.join(b, c) if b else c
                if os.path.isabs(d) and os.path.isdir(d) and d not in starts:
                    starts.append(d)
            except (OSError, ValueError):
                pass
    found, seen = [], set()
    for c in cands:
        paths = []
        for b in ([""] if os.path.isabs(c) else starts):
            full = os.path.join(b, c) if b else c
            if any(ch in c for ch in "*?["):
                paths.extend(_glob_hidden(full))
                if "[" in c:  # 文件名里真有方括号的
                    paths.append(full)
            else:
                paths.append(full)
        for full in paths:
            try:
                if not os.path.exists(full):
                    continue
                key = _dir_key(full)
            except (OSError, ValueError):
                continue
            if key in seen or not is_sensitive(full):
                continue
            seen.add(key)
            found.append((full, _in_data_root(full)))
    return found


def sensitive_revision_paths(command, bases=()):
    """Git REV:path 指向的敏感历史对象；工作树里已删除也不能因此绕过敏感检查。"""
    found = []
    for token in _loose_tokens(command):
        if re.match(r"^[A-Za-z]:[\\/]", token):
            continue
        match = re.match(r"^(?:[A-Za-z0-9_^~@{}./-]+):(.+)$", token)
        if not match:
            continue
        rel = match.group(1)
        if not rel or rel.startswith("/") or "\x00" in rel:
            continue
        candidates = [os.path.join(b, rel) for b in bases if b] or [rel]
        if any(is_sensitive(candidate) for candidate in candidates):
            found.append((candidates[0], any(_in_data_root(candidate) for candidate in candidates)))
    return found


# 写专用系统红线（比敏感黑名单更宽，但**只挡写、不挡读**）：系统目录 / 程序安装目录——写进去可能改坏系统。
# 比对前统一转 POSIX 正斜杠 + 小写。Windows 绝对路径以盘符开头（c:/…），*nix/mac 以 / 开头，两套互不误伤。
# 清单与后端 core/path-guard.ts 共用 sensitive_paths.json 一份（原先两端各写一遍，macOS 上 /etc 解析成 /private/etc 后两边一起漏）。
_SYSTEM_WRITE, _ROOT_HOME, _STARTUP, _WINDOWS_STARTUP = (re.compile("(?:" + src + ")", re.I) for src in _WRITE_SRCS)


def _posix_low(path, windows=None) -> str:
    """写红线比对用的写法：正斜杠、折叠大小写、去尾斜杠。受保护的前缀和待查的路径都走这里，两边才对得上。
    macOS / Linux 上开头多写的斜杠没有意义，并成一个（//etc 就是 /etc）；Windows 上开头两个斜杠是网络位置（\\\\主机\\共享），
    必须留着——并掉的话 \\\\dev\\share 会被当成系统的 /dev，装在网络盘上的程序目录又会失去写保护。后端 path-guard.ts 同一个口径。"""
    low = fold(str(path).replace("\\", "/").rstrip("/"))
    low = re.sub(r"^//[?.]/(?:unc/|(?=[a-z]:))", lambda m: "//" if m.group().endswith("unc/") else "", low)  # \\\\?\\C:\\… 就是 C:\\…，换个写法绕不过去
    if not (os.name == "nt" if windows is None else windows):
        low = re.sub(r"^//+", "/", low)
    return low or "/"


def _product_write_prefixes():
    """产品自身的目录前缀（engine 与产品根），从本文件位置反推——可移植、不写死绝对路径。"""
    out = set()
    try:
        here = Path(__file__).resolve()  # <产品根>/engine/owlagent_engine/fsafety.py
        for d in (here.parents[1], here.parents[2]):  # engine/ 与 产品根
            out.add(_posix_low(d))
    except Exception:
        pass
    return out


def _bundle_prefixes(program_root=None):
    """安装包里不归「改自己」管的部分（macOS / Linux），任何模式都不许写：
    macOS 的整个 OwlAgent.app——往里写一个字节签名就作废，系统下次不让打开；Linux 包里与 app 并排的 runtime（自带的 node 和 Python）。"""
    out = set()
    try:
        root = Path(program_root) if program_root else Path(__file__).resolve().parents[2]
        app = next((d for d in (root, *root.parents) if d.suffix.lower() == ".app" and (d / "Contents").is_dir()), None)
        if app is not None:
            out.add(_posix_low(app))
        elif os.name != "nt" and root.name == "app" and (root.parent / "runtime").is_dir():
            out.add(_posix_low(root.parent / "runtime"))
    except Exception:  # noqa: BLE001
        pass
    return out


_PRODUCT_PREFIXES = _product_write_prefixes()
_BUNDLE_PREFIXES = _bundle_prefixes()

# ★ 自修改模式（用户 2026-07-31 明令「让 owlagent 能用编程功能修改优化自己·带护栏」）：
#   缺省关（产品自身仍是写红线）；仅当后端判当前用户是管理员、随 payload 置 selfModify=true 时由 cli 打开——
#   打开后产品代码目录可写（配既有三代备份/一键还原/改完跑测试/提示重启的护栏链），
#   密钥/凭据/用户数据仍由 is_sensitive 焊死、系统目录仍焊死。
_SELF_MODIFY = False


def set_self_modify(enabled):
    """开关自修改模式（仅后端按「当前用户是管理员」注入 payload.selfModify 时由 cli 调用置真）。"""
    global _SELF_MODIFY
    _SELF_MODIFY = bool(enabled)


def is_protected_for_write(path, windows=None) -> bool:
    """**写专用红线**：系统目录 / 产品自身——即便不是密钥也绝不许写（防改坏系统、防产品自我改写）。
    读不受此限（读已全机放开、只挡敏感）。统一转 POSIX 正斜杠 + 小写再比对。
    自修改模式开启时（管理员明示要 OwlAgent 自己改自己），产品自身目录放行——系统目录仍拦。
    windows＝按哪种系统的路径规则看，缺省按这台电脑（给测试用）。"""
    low = _posix_low(path, windows)
    if _in_system_dir(low) or is_flow_file(path):
        return True
    sealed = set(_BUNDLE_PREFIXES)
    if not _SELF_MODIFY:
        sealed |= _PRODUCT_PREFIXES
    return any(pre and (low == pre or low.startswith(pre + "/")) for pre in sealed)


def _in_system_dir(low) -> bool:
    if _SYSTEM_WRITE.search(low):
        return True
    return bool(_ROOT_HOME.search(low)) and not _ROOT_HOME.search(_posix_low(os.path.expanduser("~")))


_FLOWS_DIR = re.compile(r"/rpa/(?:workspaces/[^/]+/)?flows(?:/|$)")


def is_flow_file(path, follow=False) -> bool:
    """这个位置是不是产品存操作流程的地方（<数据根>/rpa/flows、<数据根>/rpa/workspaces/*/flows，连同里面的旧版本）。
    步骤是不是模型写的就记在流程文件里，直接改文件能把这个记号抹掉；所以改流程只走 rpa_generate_flow 和流程面板。
    上级目录的链接解开再比；path 自己是链接时按它摆在哪算，follow＝也看它指向哪。"""
    try:
        raw = str(path)
        full = os.path.abspath(raw)
        if follow:
            target = os.path.realpath(raw)
            # 目标和原位置完全相同时，只核实一次目录。不同拼写仍逐个检查。
            if target != full and is_flow_file(target):
                return True
        key = _dir_key(os.path.dirname(full)) + "/" + fold(os.path.basename(full))
    except (OSError, ValueError):
        return False
    # 只有解开父目录、折叠名称后的路径中出现流程目录，才可能在某个数据根之后匹配。
    # 先检查路径形状，避免为无关文件反复访问磁盘。链接目标和链接自身都走这一步。
    if not _FLOWS_DIR.search(key):
        return False
    return any(key.startswith(r + "/") and _FLOWS_DIR.match(key, len(r)) for r in _data_roots())


def is_startup_file(path, windows=None) -> bool:
    """「登录时自动运行」的位置。macOS / Linux 看当前用户主目录里的 LaunchAgents、autostart / systemd 用户服务、shell 启动文件；
    Windows 看“启动”文件夹和 PowerShell 的 profile.ps1（注册表、计划任务另有命令规则管）。windows＝按哪种系统看，缺省按这台电脑。"""
    windows = os.name == "nt" if windows is None else windows
    low = _posix_low(path, windows)
    if windows:
        return bool(_WINDOWS_STARTUP.search(low))
    # 主目录后必有一个斜杠。短路径的所有后缀都不合清单时，换任何主目录也不匹配。
    # 对可能匹配的路径仍逐次查询真实主目录，深路径继续直接核对，避免反复截取长字符串。
    if low.count("/") <= 12 and not any(_STARTUP.match(low[m.start():]) for m in re.finditer("/", low)):
        return False
    for home in {_posix_low(os.path.expanduser("~")), _posix_low(os.path.realpath(os.path.expanduser("~")))}:
        if home != "/" and low.startswith(home + "/") and _STARTUP.match(low[len(home):]):
            return True
    return False


def writes_system(path, windows=None) -> bool:
    """命令往这个路径写，算不算改系统设置（系统目录 / 登录启动项）。"""
    return _in_system_dir(_posix_low(path, windows)) or is_startup_file(path, windows)


def _key_suffix_note(*paths) -> str:
    """macOS 上 .key 既是私钥的后缀，也是 Keynote 演示文稿的缺省格式：照旧拦，但说清为什么、怎么办。后端 path-guard.ts 同一句话。"""
    if sys.platform != "darwin" or not any(str(p).lower().endswith(".key") for p in paths):
        return ""
    return ".key 也是私钥文件的后缀，所以 Keynote 演示文稿目前也会被拦。请先在 Keynote 里导出成 pptx 或 PDF。"


def _lexical_absolute(path: str, root: Path) -> Path:
    reject_foreign_path(path)
    cand = Path(expand_home(path).strip())
    return Path(os.path.abspath(os.path.normpath(str(cand if cand.is_absolute() else root / cand))))


def lexical_path(path) -> Path:
    """用户给的路径展开成绝对路径，但**不解开链接**（删链接时要认出它本身是链接）。"""
    return _lexical_absolute(path, managed_root())


def resolve_in_root(path: str, root: Path | None = None, keep_drive: bool = False) -> Path:
    """**写用**：相对路径以受管根为起点，绝对路径按本机位置使用；原始路径与 realpath 都过敏感闸，
    解析后再过系统目录 / 产品自身与能力授予根。其余本机合法写入能力不变。"""
    if not isinstance(path, str) or not path.strip():
        raise SafetyError("没给文件路径。")
    if not keep_drive:
        path = remap_missing_drive(path)
    root = (root or managed_root())
    raw = _lexical_absolute(path, root)
    full = raw.resolve()
    if is_sensitive(raw) or is_sensitive(full):
        raise SafetyError(f"这是密钥 / 凭据类敏感文件，按安全红线不能写：{path}。" + _key_suffix_note(raw, full))
    if is_flow_file(raw, follow=True):
        raise SafetyError(f"这是已保存的操作流程，不能直接写、改、删它的文件：{path}。改流程请用 rpa_generate_flow 或流程面板。")
    if is_protected_for_write(full) or (os.name != "nt" and is_protected_for_write(raw)):
        raise SafetyError(f"这是系统目录或产品自身这类要害位置，按安全红线不能写：{path}。")
    if is_startup_file(raw) or is_startup_file(full):
        raise SafetyError(f"这是登录时会自动运行的启动项 / 启动文件，不能直接写：{path}。确实要改，先把内容写到工作区里的文件，"
                          "再用 run_command 复制或追加过去（要删也用 run_command）——会让用户当场点一下确认。")
    try:
        from .tooling import policy as _cp

        _cp_ok, _cp_reason = _cp.check_path("write", str(full))
        if not _cp_ok:
            raise SafetyError(f"这个位置不在本次任务允许的文件范围内（{_cp_reason}）。")
    except SafetyError:
        raise
    except Exception as exc:
        raise SafetyError("暂时无法核对本次文件许可，操作已停止。") from exc
    return full


def resolve_for_read(path: str, root: Path | None = None) -> Path:
    """**读用**：本机任意非敏感位置仍可读；相对路径以受管根为起点。
    原始路径（含链接别名）与 realpath 都过敏感闸，返回供后续打开使用的真实绝对路径。"""
    if not isinstance(path, str) or not path.strip():
        raise SafetyError("没给文件路径。")
    path = remap_missing_drive(path)
    root = (root or managed_root())
    raw = _lexical_absolute(path, root)
    full = raw.resolve()
    if is_sensitive(raw) or is_sensitive(full):
        raise SafetyError(f"这是密钥 / 凭据 / 系统要害类文件，按安全红线不能读（避免把密钥泄露给模型）：{path}。" + _key_suffix_note(raw, full))
    if is_special_file(full):
        raise PathUnusable(f"这是设备、管道或套接字，不是普通文件，读它会一直读不完或一直等下去：{path}。")
    try:
        from .tooling import policy as _cp

        _cp_ok, _cp_reason = _cp.check_path("read", str(full))
        if not _cp_ok:
            raise SafetyError(f"这个位置不在本次任务允许的文件范围内（{_cp_reason}）。")
    except SafetyError:
        raise
    except Exception as exc:
        raise SafetyError("暂时无法核对本次文件许可，操作已停止。") from exc
    return full


def is_special_file(path) -> bool:
    """设备（/dev/zero）、命名管道、套接字：读起来没有尽头或一直等，一律不读。普通文件、文件夹、不存在的都不算。"""
    if os.name == "nt":
        return False
    try:
        mode = os.stat(path).st_mode
    except (OSError, ValueError):
        return False
    return not (stat.S_ISREG(mode) or stat.S_ISDIR(mode))


def permission_note(path) -> str:
    """这个路径是不是「有、但不让看」→ 说清是权限问题和怎么放开；不是就回空串（Windows 一律空串，文案照旧）。
    不分清的话，没授权的文件夹会被说成「没找到」，用户会以为文件丢了。"""
    if os.name == "nt":
        return ""
    try:
        if os.path.isdir(path):
            with os.scandir(path):
                pass
        else:
            with open(path, "rb"):
                pass
    except PermissionError as exc:
        from . import platforminfo

        # macOS 的隐私授权拦截报 EPERM；文件本身的权限位不许读报 EACCES，两种办法不一样
        return "没有权限读取：%s。%s" % (path, platforminfo.privacy_hint(by_system=exc.errno == errno.EPERM))
    except OSError:
        pass
    return ""


def _is_mac_sidecar(path) -> bool:
    """macOS 往 U 盘、共享文件夹拷东西时顺手生成的「._文件名」（只装图标、标签这类附属信息）：不是用户的文档，
    当文档读会记成「损坏」。看文件头确认，名字恰好以 ._ 开头的正常文件不误伤。"""
    if not path.name.startswith("._"):
        return False
    try:
        with open(path, "rb") as fh:
            return fh.read(4) == b"\x00\x05\x16\x07"
    except OSError:
        return False


SENSITIVE_SKIP_REASON = "敏感(不外泄)"
OUTSIDE_ROOT_SKIP_REASON = "根外链接(不越出起始根)"
CYCLE_DIR_SKIP_REASON = "循环目录(已按真实目录去重)"
RESOLVE_SKIP_REASON = "路径未通过安全解析"
NO_PERMISSION_SKIP_REASON = "没有权限读取"
SPECIAL_SKIP_REASON = "设备/管道(不是普通文件)"
SIDECAR_SKIP_REASON = "macOS附属信息文件"


@dataclass
class ReadFileEntry:
    path: Path
    real_path: Path | None
    skip_reason: str = ""

    @property
    def name(self):
        return self.path.name


@dataclass
class ReadDirEntry:
    path: Path
    real_path: Path
    dirnames: list
    files: list

    @property
    def filenames(self):
        return [f.name for f in self.files]


def _real_path_key(path) -> str:
    return os.path.normcase(os.path.normpath(os.path.realpath(os.path.abspath(str(path)))))


def _within_real_root(path, root) -> bool:
    try:
        path_key, root_key = _real_path_key(path), _real_path_key(root)
        return path_key == root_key or os.path.commonpath((path_key, root_key)) == root_key
    except (OSError, TypeError, ValueError):
        return False


def _tree_error_reason(exc) -> str:
    text = str(exc)
    if "不是普通文件" in text:
        return SPECIAL_SKIP_REASON
    return SENSITIVE_SKIP_REASON if any(w in text for w in ("敏感", "密钥", "凭据")) else RESOLVE_SKIP_REASON


def _tree_file(path, root) -> ReadFileEntry:
    try:
        real = resolve_for_read(str(path))
    except SafetyError as exc:
        return ReadFileEntry(path, None, _tree_error_reason(exc))
    except Exception:  # noqa: BLE001 单个路径解析失败不连累整棵树，也绝不退回去读原路径
        return ReadFileEntry(path, None, RESOLVE_SKIP_REASON)
    if not _within_real_root(real, root):
        return ReadFileEntry(path, real, OUTSIDE_ROOT_SKIP_REASON)
    if _is_mac_sidecar(real):
        return ReadFileEntry(path, None, SIDECAR_SKIP_REASON)
    return ReadFileEntry(path, real)


def walk_for_read(start, skip_dirs=(), on_skip=None):
    """按确定 DFS 顺序遍历一棵读取树；目录用 realpath 打开，文件携带已校验的 realpath。
    起始根本身先解析，之后的每个目录与文件都重新过 resolve_for_read；真实路径越出该起始根、
    敏感或无法安全解析的项只跳过并记因。真实目录键阻止链接循环与重复下钻，根内链接仍可读。"""
    raw_start = _lexical_absolute(str(start), managed_root())
    real_start = resolve_for_read(str(start))
    skipped = set(skip_dirs or ())
    seen_dirs = {_real_path_key(real_start)}
    pending = [(raw_start, real_start)]

    def note(kind, path, real, reason):
        if on_skip is not None:
            on_skip({"kind": kind, "path": path, "real_path": real, "reason": reason})

    while pending:
        raw_dir, real_dir = pending.pop()
        try:
            with os.scandir(real_dir) as scan:
                entries = list(scan)
        except OSError as exc:
            note("directory", raw_dir, real_dir, NO_PERMISSION_SKIP_REASON if isinstance(exc, PermissionError) else RESOLVE_SKIP_REASON)
            continue
        dirnames, filenames = [], []
        for entry in entries:
            try:
                if entry.is_dir(follow_symlinks=True):
                    dirnames.append(entry.name)
                else:
                    filenames.append(entry.name)
            except OSError:
                filenames.append(entry.name)
        dirnames.sort()
        filenames.sort()
        files = [_tree_file(raw_dir / name, real_start) for name in filenames]
        current = ReadDirEntry(raw_dir, real_dir, dirnames, files)
        yield current
        children = []
        for name in current.dirnames:
            if name in skipped:
                continue
            raw_child = raw_dir / name
            try:
                real_child = resolve_for_read(str(raw_child))
            except SafetyError as exc:
                note("directory", raw_child, None, _tree_error_reason(exc))
                continue
            except Exception:  # noqa: BLE001 不退回读取未校验目录
                note("directory", raw_child, None, RESOLVE_SKIP_REASON)
                continue
            if not _within_real_root(real_child, real_start):
                note("directory", raw_child, real_child, OUTSIDE_ROOT_SKIP_REASON)
                continue
            key = _real_path_key(real_child)
            if "AppData" in skipped and sys.platform == "darwin" and key == _real_path_key(os.path.expanduser("~/Library")):
                continue  # macOS 上与 AppData 对应的是主目录下的 Library（只认这一个，项目里的同名文件夹照读）
            if key in seen_dirs:
                note("directory", raw_child, real_child, CYCLE_DIR_SKIP_REASON)
                continue
            seen_dirs.add(key)
            children.append((raw_child, real_child))
        pending.extend(reversed(children))


# 灾难性操作（§7.1）：**任何模式都直接拒绝**。刻意保守——只拦"明确会毁机器 / 删根 / 抹盘 / 关机"的，
# 不误伤"删个子目录"这类（那属 §7.2 危险但合法、走确认，不在这里拦）。
# 裸磁盘设备（含云上 virtio=vd / Xen=xvd 根盘、eMMC/SD=mmcblk）：往它写＝直接抹盘。
# **同一份设备清单只留这一处**，下面 dd / 重定向 / shred|blkdiscard 三条裸盘规则共用——
# 改一处先摸全链、绝不再各写一份各漏一截（云服务器根盘多是 /dev/vda、/dev/xvda，原清单恰好都漏了）。
# macOS 的 rdisk（绕过缓存的同一块盘）、Linux 的 dm- / 网络盘 nbd / zd·zvol / pmem / 大机 dasd 也在内。
_RAW_DISK_DEV = r"/dev/(?:sd|nvme|hd|r?disk|mmcblk|vd|xvd|mapper/|md\d|loop\d|dm-|nbd|zd\d|zvol/|pmem|dasd|bcache|drbd|mtdblock)"

# Windows 上程序名后面常带扩展名，写全路径时外面还有引号：sc.exe、npm.cmd、"C:\…\git.exe" push 都是那个程序。
# 不带扩展名就不认引号：findstr "net" user.txt 只是在搜字。
_EXE = r"(?:\.(?:exe|com|cmd|bat|ps1)[\"']?)?"

# 只识别开头的 \b单词 或 \b(?:单词|单词)，其余格式不预筛。
_START_WORDS = re.compile(r"\\b(?:([A-Za-z][A-Za-z0-9-]*)|\(\?:([A-Za-z0-9-]+(?:[0-9]\?)?(?:\|[A-Za-z0-9-]+(?:[0-9]\?)?)+)\)(-?))")


def _starts(pattern):
    # 只有程序名不区分大小写（curl -T 和 -t 的语义不同）。后缀保留原来的分支和开关检查。
    if m := re.match(r"\(\?i:\\b([A-Za-z]+)\\b\)", pattern.pattern):
        pattern = re.compile(r"\b" + m[1] + r"\b" + pattern.pattern[m.end():], pattern.flags)
    words = _single_start(pattern)
    if words or r"|\b" not in pattern.pattern or pattern.groups or pattern.flags & ~(re.I | re.U):
        return words
    # 只拆能分别编译的顶层选项。分隔处若处于组内、字符类中或转义后，
    # 片段将无法独立编译。任一选项没有确定前缀时继续匹配整个原表达式。
    choices = []
    for i, part in enumerate(pattern.pattern.split(r"|\b")):
        try:
            branch = re.compile((r"\b" if i else "") + part, pattern.flags)
        except re.error:
            return ()
        words = _single_start(branch)
        if not words or any(len(word) < 2 for word in words):
            return ()
        choices.extend(words)
    return tuple(choices)


def _single_start(pattern):
    start = _START_WORDS.match(pattern.pattern)
    if not start or pattern.groups or pattern.flags & ~(re.I | re.U):
        return ()
    tail = pattern.pattern[start.end():]
    # 末尾的可选数字不属于必含前缀，后缀仍需通过顶层分支检查。
    first = start[1]
    if first and first[-1].isdigit() and tail.startswith("?"):
        first, tail = first[:-1], tail[1:]
    if tail.startswith(("?", "*", "{", "(?#")):
        return ()
    # 正则的条件组只允许两个分支。把后缀放在第二支试编译；若另有顶层 |，整条继续常规匹配。
    if "|" in tail:
        try:
            re.compile("()(?(1)|" + tail + ")", pattern.flags)
        except re.error:
            return ()
    if first:
        return (first.lower(),)
    return tuple(word[:-2] if word.endswith("?") else word + start[3] for word in start[2].lower().split("|"))


class _RuleBuilder:
    """导入时编译匹配规则。索引中只保留表达式和字面量，不记录被检查的命令。"""

    def __init__(self):
        self.required = {}
        self.branches = {}

    def requires(self, prefix, part, suffix=""):
        """完整表达式必含 part。长行先搜这一段，避免每次遇到程序名就从当前位置回溯到行尾。"""
        pattern = re.compile(prefix + part + suffix, re.I)
        self.required[pattern] = re.compile(part, re.I), _starts(pattern)
        return pattern

    def combined(self, patterns):
        """同组只关心有无命中。相同标志、没有捕获和反向引用的模式可共用一次搜索。"""
        grouped, separate = {}, []
        for pattern in patterns:
            if pattern not in self.required and not pattern.groups and pattern.pattern.startswith((r"\b", r"(?i:\b")):
                grouped.setdefault(pattern.flags, []).append(pattern)
            else:
                separate.append(pattern)

        def combine(parts, flags):
            return re.compile("|".join("(?:" + p.pattern + ")" for p in parts), flags)

        combined = []
        for flags, group in grouped.items():
            union = combine(group, flags)
            known, other = [], []
            original = tuple((p, _starts(p)) for p in group)
            for p, words in original:
                if words:
                    known.extend(words)
                else:
                    other.append(p)
            # 有候选词时按原顺序检查，全部缺失时合并搜索剩余分支。
            self.branches[union] = tuple(dict.fromkeys(known)), combine(other, flags) if other else None, original
            combined.append(union)
        return tuple(combined + separate)


_rules = _RuleBuilder()


def _matches(text, patterns):
    # Unicode 的 re.I 含额外大小写等价，只有长 ASCII 输入可用简单字面量预筛。
    lower = text.lower() if type(text) is str and len(text) >= 256 and text.isascii() else None
    for pattern in patterns:
        if lower is not None and (branch := _BRANCHES.get(pattern)):
            known, remaining, original = branch
            if not any(map(lower.__contains__, known)):
                if remaining is not None and remaining.search(text):
                    return True
            else:
                for check, words in original:
                    if (not words or any(map(lower.__contains__, words))) and check.search(text):
                        return True
            continue
        required = _REQUIRED.get(pattern)
        if required is not None:
            piece, words = required
            if lower is not None and words and not any(map(lower.__contains__, words)):
                continue
            if not piece.search(text):
                continue
        if pattern.search(text):
            return True
    return False



_CATASTROPHIC = [
    re.compile(r":\s*\(\s*\)\s*\{\s*:\s*\|\s*:?\s*&\s*\}\s*;\s*:"),                       # fork 炸弹 :(){ :|:& };:
    # rm 删根 / 系统目录：递归 / 强制删一个绝对 / 系统路径 → 任何写法都拒。原写法只认**单短横旗簇**（-rf / -r -f…）
    # 且要求含 r/f 的那簇紧邻目标之前，于是 GNU rm 完全等价的**长旗**写法会从 catastrophic 悄悄降级成 dangerous
    # （有人值守时竟可确认后照删 /etc）：`rm --recursive --force /etc`（全长旗）、`rm -r --force /etc`（长旗夹在
    # 短旗与目标之间）、`rm --force -r /etc`（长旗在前）——与本文件已修的 -Recurse/-Force 换位、git clean -fd
    # 半途 \b 同属"换个旗形就绕过红线"一类。改为：含 r/f 的旗认**短簇或长旗 --recursive/--force**、且允许别的旗
    # （短 / 长）夹在两侧；但**目标仍须紧邻旗之后**（不放任意间隔）——否则 `rm -rf ./build ; touch /tmp/x` 会因
    # 后面出现 /tmp 被误判成删根。相对路径（./x、proj）无绝对目标、仍只判 dangerous，绝不误伤。
    _rules.requires(r"\brm\b"
               r"(?:\s+--?[a-zA-Z][a-zA-Z0-9-]*)*"                        # 前置旗（短 -x 或长 --xxx，顺序无关）
               r"\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*|--(?:recursive|force)\b)"  # 递归 / 强制旗：短簇含 r/f 或长旗
               r"(?:\s+--?[a-zA-Z][a-zA-Z0-9-]*)*"                        # 后置旗（允许 --force 夹在 -r 与目标之间）
               r"\s+[\"']?", r"(?:/|~|/\*"
               r"|/(?:etc|usr|bin|sbin|lib|lib64|boot|var|root|sys|proc|dev|home)\b)"),  # rm 递归强删根 / 系统（旗形无关）
    re.compile(r"\bmkfs(?:\.[a-z0-9]+)?\b|\bmke2fs\b", re.I),                            # mkfs.* / mke2fs 建文件系统(抹盘)
    _rules.requires(r"(?:^|[\s\"'(&|;])(?:(?:[a-z]:[\\/]|\\\\|[\\/])[^\"\r\n;&|]*?[\\/])?",
               "format", r"(?:\.(?:com|exe|cmd|bat))?[\"']?\s+[\"']?[a-z]:"),          # Windows format 全后缀 / 绝对路径 / 引号 / cmd·PowerShell 包装；Format-Table、format-patch 不同名
    re.compile(r"\bdd\b[^\n]*\bof=\s*[\"']?" + _RAW_DISK_DEV, re.I),                            # dd 裸写磁盘（统一清单：含云盘 vd/xvd）
    re.compile(r">\|?\s*[\"']?" + _RAW_DISK_DEV, re.I),                                            # 重定向裸写磁盘 > /dev/sda 等。原尾部 \b 卡在 sd|a 两字母之间→对真实设备名(sda/nvme0n1/disk0…)一律失配＝这条规则原本形同虚设；去掉 \b 修好，并入统一清单(含 vd/xvd/mmcblk)
    re.compile(r"\b(?:shred|blkdiscard)\b[^\n]*\s" + _RAW_DISK_DEV, re.I),                # shred/blkdiscard 抹裸磁盘（仅针对 /dev/磁盘设备；shred 普通文件无裸盘→仍走危险确认、不在此拦）
    re.compile(r"\b(?:Clear-Disk|Format-Volume)\b", re.I),                               # PowerShell 抹盘/格式化卷（Format-Table/List 等输出格式化不同名、不误伤）
    # 关机 / 重启（灾难级：任何模式都拒）。原写法只逮 *nix 的 shutdown/reboot/halt/poweroff 与 init 0|6，漏了两组
    # 完全等价的常用写法、从 catastrophic 悄悄降级成 ok（有人值守时竟可确认后照关机 / 重启）——与本文件已把 format
    # 补 Format-Volume、抹盘补 Clear-Disk 同一"补齐平台等价写法"手法：① PowerShell 原生 Stop-Computer（关机）/
    # Restart-Computer（重启）——Windows 上比 shutdown.exe 更地道；只逮这两个具名 cmdlet，不误伤 Stop-Process 杀进程 /
    # Restart-Service 重启服务（那些各归危险 / ok）。② SysV 的 telinit 0|6 是 init 0|6 的同义词（切运行级到停机 / 重启），
    # 两条仍限 [06]，故 init 1 / telinit 1 单用户、telinit q 重载配置都不误升灾难。
    re.compile(r"\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b"
               r"|\b(?:init|telinit)\s+[06]\b", re.I),                                          # 关机 / 重启（含 PowerShell / SysV 等价写法）
    re.compile(r"\bdiskpart\b|\bcipher" + _EXE + r"\s+/w\b", re.I),                        # 抹盘 / 安全擦除
    # PS 递归强删 根 / 系统：原写法用**顺序**匹配 -Recurse[^\n]*-Force，可两旗一换位就绕过（PowerShell 里
    # `-Recurse -Force` 与 `-Force -Recurse` 完全等价、都极常用）——那样 catastrophic 悄悄降级成 dangerous（有人值守时
    # 竟可确认后照删 C:\Windows）。改用**两个独立前瞻**、旗序无关（与 line 171 递归 chmod/chown 砸裸根同一手法）。
    # 又：Remove-Item 的 PS 别名 ri / rm / rmdir / rd / del / erase 原先只逮 Remove-Item 本名，`ri -Force -Recurse \System32\x`
    # 竟落到 ok——一并补齐（本规则**必带 -Recurse 且 -Force 且系统 / 盘根目标**，故加别名不误伤：普通 rm -rf ./x、
    # 删深路径 C:\Users\me\proj 都因目标非盘根 / 非 Windows 而仍只判 dangerous、绝不升灾难）。
    # 下列两个匹配在动词后只查本行后缀中是否存在各条件，第一处动词就覆盖了同一行所有后续候选。
    # 用行首断言和前瞻捕获锁定第一处，避免含数千个重复词的行反复从头扫到尾。兼容 Python 3.10。
    _rules.requires(r"(?m:^)(?=([^\n]*?\b(?:Remove-Item|ri|rm|rmdir|rd|del|erase)\b))\1"
               r"(?=[^\n]*\s", r"-Recurse\b", r")(?=[^\n]*\s-Force\b)"
               r"[^\n]*(?:[\\/]\*|\\Windows\b|\\System32\b|\s[A-Za-z]:[\\/]?\s*$)"),   # PS 递归强删 根/系统（旗序无关 + 别名齐）
    # cmd 递归删 根 / 系统：同上——原写法要求 /s 在盘符**之前**，`del C:\Windows /s`（目标在前）一换位就降级成 dangerous。
    # 改用前瞻断言「/s 出现在命令里任意处」，与盘根目标各自独立、先后无关。
    _rules.requires(r"(?m:^)(?=([^\n]*?\b(?:del|rd|rmdir)\b))\1(?=[^\n]*\s/s\b)[^\n]*\b[A-Za-z]", r":\\", r"(?:\s|\*|$|Windows)"),  # cmd 递归删 根/系统（/s 与目标先后无关）
    _rules.requires(r"\brm\b(?=[^\n]*", r"--no-preserve-root", r")(?=[^\n]*\s[\"']?/(?:\s|$|\*|[\"']))"),   # rm --no-preserve-root **且**有裸根 /：二者俱在才灾难（删根的别样写法——flag 夹在 -rf 与 / 之间会绕过上面那条 rm-rf 规则）；只带 flag 删本地文件（无裸根）该 flag 是惰性的、仍属危险走确认、不在此拦
    re.compile(r"\b(?:chmod|chown)\b(?=[^\n]*\s-[a-zA-Z]*R)(?=[^\n]*\s[\"']?/(?:\s|$|\*|[\"']))", re.I),  # 递归 chmod/chown 砸**裸根** /（-R 在前后皆可）→ 废系统权限/属主；深路径/本地路径不误伤
    re.compile(r"\bwipefs\b[^\n]*(?:\s-[a-zA-Z]*a\b|--all\b)", re.I),                              # wipefs -a/--all 抹磁盘文件系统签名（裸 wipefs 只读列出、不拦）
    # —— macOS：抹盘 / 分区 / 建文件系统 / 关系统保护 / 清启动参数 / 脚本触发关机（diskutil list、info 这类只看的不拦）——
    re.compile(r"\bdiskutil\b(?:\s+quiet)?\s+(?:(?:apfs|ap|cs|corestorage|ar|appleraid)\s+(?:delete(?!Snapshot)\w*|erase\w*)"
               r"|erase\w*|partitionDisk|zeroDisk|randomDisk|secureErase|reformat)\b", re.I),
    re.compile(r"\bnewfs(?:_[a-z0-9]+)?(?=\s)|\basr\b[^\n]*\s--?erase\b", re.I),
    re.compile(r"\bcsrutil\s+(?:disable|authenticated-root\s+disable)\b|\bnvram\s+-[a-z]*c\b", re.I),
    re.compile(r"\bosascript\b[^\n]*(?:(?:System\s+Events|Finder|loginwindow)\b[^\n]*\b(?:shut\s*down|restart)\b|\baevtr(?:sdn|rst)\b)", re.I),
    # —— Linux：毁加密头 / 存储池 / 逻辑卷 / 分区表 / 固件级擦盘（status、list 这类只看的不拦）——
    re.compile(r"\bcryptsetup\b[^\n;&|]*\s(?:luksFormat|erase|luksErase|luksKillSlot)\b", re.I),
    re.compile(r"\bzpool\s+(?:destroy|labelclear)\b|\b(?:vg|lv|pv)remove\b(?=\s)|\bmdadm\b[^\n;&|]*\s--zero-superblock\b", re.I),
    re.compile(r"\bhdparm\b[^\n;&|]*\s--(?:security-erase|trim-sector|make-bad-sector)|\bnvme\s+(?:format|sanitize)\b"
               r"|\bbadblocks\b[^\n;&|]*\s-[a-z]*w", re.I),
]


def is_catastrophic(command: str, cwd: str | None = None, windows: bool | None = None) -> bool:
    """命令是否属于「任何模式都禁止」的灾难性操作（§7.1）。供终端 / 代码执行能力接入时**第一道拦**。
    cwd＝命令的工作目录（知道就给）：在主目录里跑「rm -rf *」与「rm -rf ~」是一回事。
    windows＝命令最外层是不是交给 Windows 的 cmd 跑，缺省按这台电脑（下面几个函数同此）。"""
    return CommandCheck(command, cwd, windows, _reuse=False).is_catastrophic()


_CATASTROPHIC_CHECKS = _rules.combined(_CATASTROPHIC)



def _can_reuse_words(segments):
    """同一解析里的只读字面量可能共用对象。含可写回的名单或容器时整条重拆。"""
    seen = {}
    previous = None
    for seg in segments:
        if seg is previous:
            continue
        previous = seg
        if seg.box is not None or seg.source is not None:
            return False
        # 同一命令头可能配不同的词表或重定向。只省去同一份词表的重复遍历。
        prior = seen.get(seg._head)
        if prior is seg:
            continue
        if prior is None or seg.words is not prior.words:
            if any(w.listed is not None for w in seg.words):
                return False
        if seg.writes and any(w.listed is not None for w in seg.writes):
            return False
        if seg.reads and any(w.listed is not None for w in seg.reads):
            return False
        seen[seg._head] = seg
    return True



class CommandCheck:
    """同一次检查按需拆一次命令。只复用拆词，路径、权限和每项判断照常重新检查。"""

    def __init__(self, command: str, cwd: str | None = None, windows: bool | None = None, *, _reuse=True):
        self._reuse = _reuse
        self._command = command or ""
        self._cwd = cwd
        self._windows = windows
        self._parsed = None

    def _parse(self):
        from . import shellscan

        # 单项接口只调用一次，不必为后续复用准备环境副本或扫描可变名单。
        if not self._reuse:
            return shellscan.parse(self._command, self._cwd, self._windows, _readonly=True)
        # 解释器会读取环境变量、主目录。只在这一次调用内复用，不把命令或环境留到下一次。
        # CPython 的原生环境表可以直接比较，避免每遍检查都重新解码整个环境。
        # 只在本次检查里保存独立快照。替换过的映射仍按公开接口读取。
        data = shellscan._environment_data()
        current = data if data is not None else dict(os.environ)
        key = (self._command, self._cwd, self._windows, os.name, shellscan._OLD_BASH, data is not None)
        if self._parsed is not None and self._parsed[0] == key and self._parsed[1] == current:
            return self._parsed[2]
        self._parsed = None
        snapshot = current.copy() if data is not None else current
        segments = shellscan.parse(self._command, self._cwd, self._windows, _readonly=True)
        # 容器、批量名单会把已判结果写回 box.away / names.verdict。带这些对象的整条重拆。
        # POSIX 的 ~用户名 还可能从系统账号表查得，不能只看环境变量。
        if "~" not in self._command and _can_reuse_words(segments):
            after = shellscan._environment_data() if data is not None else dict(os.environ)
            if snapshot == after:
                self._parsed = (key, snapshot, segments)
        return segments

    def is_catastrophic(self) -> bool:
        if _matches(self._command, _CATASTROPHIC_CHECKS):
            return True
        from . import cmdrules

        return cmdrules._wipes_segments(self._parse(), _RAW_DISK_RE)

    def plan_confirm_kind(self) -> str:
        for group, name in _PLAN_CHECKS:
            if _matches(self._command, group):
                return name
        from . import cmdrules

        return cmdrules._confirm_kind(self._command, self._parse, lambda p: writes_system(p, self._windows),
                                      lambda p: is_startup_file(p, self._windows), is_readonly_safe, lambda p: is_flow_file(p, follow=True))

    def classify(self) -> str:
        if self.is_catastrophic():
            return "catastrophic"
        if (is_obfuscated_exec(self._command, self._windows) or _matches(self._command, _DANGEROUS_CHECKS)
                or self.plan_confirm_kind()):
            return "dangerous"
        return "ok"


_RAW_DISK_RE = re.compile(_RAW_DISK_DEV, re.I)


# ——— 挂着步骤计划也要当场点一下的三类（用户 2026-09-24「你决定」·第四份自检 v2·B2）———
# 2026-07-31 明令「编程别被确认打断」：挂着计划时危险但合法的命令直接跑——这条体验不动（删改文件、装软件、跑脚本、杀进程、改权限
#   照旧直接跑）。只把**往外发数据 / 对外发布 / 改系统设置**这三类剔出来：它们一出去就收不回、或改的是这台电脑本身，
#   而模型只要先设一个计划就能绕过确认（被网页 / 文件里的恶意指令借手外泄、推代码、做持久化）。三组原样并回 _DANGEROUS。
_EGRESS = [  # 往外发数据：上传 / 远程拷贝 / 带数据的网络请求
    re.compile(r"\b(?:scp|rsync|sftp)\b", re.I),                                    # 远程拷贝 / 上传
    # curl 上传 / 写：-X POST/PUT/DELETE/PATCH（含 -XPOST 粘连）、-T 上传文件、-F multipart 表单、--data* / --upload-file。
    # **精确语义、不粗匹配**（与下面 line 204-206「-d 大小写敏感」同一手法）：curl 短旗**大小写敏感**——只逮大写那几个上传旗，
    #   绝不误伤小写同名的**只读旗**：-T 上传 vs -t telnet 选项、-F 表单 vs -f 失败即退（`curl -f URL` 是最常见的下载写法）、
    #   -X 请求方法 vs -x 代理。故不开全局 re.I、只对**命令名 curl** 与**方法名 POST/…** 忽略大小写；旗字母 X/T/F 保持大小写敏感。
    # 又：-T/-F 不再用尾部 \b 收口——那个 \b 落在旗字母后、一旦「后一个字符仍是单词字符」就失配（与 line 211「> /dev/sd\b」、
    #   line 210「git clean -fd」同一类 **\b-半途-卡词** 缺陷），会漏掉最常见的**粘连写法** -Tfile.zip / -Fname=@file（真上传却被漏成 ok）；
    #   -T/-F 后必紧跟其文件 / 表单参数（粘连或空格），故直接匹配 ` -T` / ` -F` 即可、粘连与空格两种写法都逮住。
    # 这几条只是底线：和别的开关连写的（-sF、-sSTa.zip、-sXPOST）、--form / --request 这些长写法，由 cmdrules._curl_sends 按开关逐个认。
    re.compile(r"(?i:\bcurl\b)[^\n]*\s-(?:X\s*(?i:POST|PUT|DELETE|PATCH)\b|T|F|-data\b|-upload-file\b)"),  # 上传 / 写
    # 同一逻辑「curl 往服务器发数据＝可能外泄、先确认」上一条只逮了长形 --data/--data-raw/-F/-T/-X POST，漏了**短形 -d 与新版 --json**；
    # 改一处先摸全链、把短形补齐。-d **大小写敏感**（curl 里 -d=发数据、-D=把响应头存文件是另一码事），所以不开全局 re.I、只对命令名 curl 忽略大小写：
    re.compile(r"(?i:\bcurl\b)[^\n]*\s(?:-d|--json\b)"),                            # curl -d（含 -d@file 上传文件、-dxxx 粘连写法）/ --json：发请求体数据
    re.compile(r"(?i:\bwget\b)[^\n]*\s--(?:post-data|post-file|body-data|body-file)\b"),  # wget POST / 传文件；纯下载 wget URL 不含这些标志、仍按只读放行不拦
    # PowerShell：iwr、irm 是简写；5.1 里 curl、wget 也是它的别名；开关可以只写开头几个字母，值可以带引号或用冒号连着
    re.compile(r"\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl|wget)\b[^\n]*(?:-Me(?:t\w*)?[\s:]*[\"']?(?:Post|Put|Delete|Patch)\b|\s-InF\w*[\s:])", re.I),
    # 只写 .UploadFile 会连「在代码里搜 api.uploadFile(」也拦下来，所以要和 WebClient 一起出现才算
    re.compile(r"\bWebClient\b[\s\S]*?\.Upload(?:File|Data|String|Values)\w*", re.I),
    re.compile(r"\bStart-BitsTransfer\b[^\n]*-Tr\w*[\s:]+[\"']?Upload|\bbitsadmin\b[^\n]*\s/upload\b|\bSend-MailMessage\b", re.I),
]
# git 和子命令之间可以夹着的全局选项：git -C 目录 push、git -c 键=值 push、git --git-dir 目录 push 都是推送
# 用时忽略大小写，-C 和 -c 只能写一支：写成两支会成倍回溯，一条长命令就能把引擎卡死
_GIT_OPTS = (r"\bgit" + _EXE + r"(?:\s+(?:(?:-c|--git-dir|--work-tree|--namespace|--exec-path)\s+(?:\"[^\"]*\"|'[^']*'|\S+)"
             r"|-(?!(?:c|-git-dir|-work-tree|-namespace|-exec-path)\s)\S+))*\s+")
_PUBLISH = [  # 对外发布：推代码到远端 / 发包 / 推镜像 / 发版本
    re.compile(_GIT_OPTS + r"push\b", re.I),                                        # 推送：对外发布 / 可能外泄
    re.compile(r"\b(?:npm|yarn|pnpm)" + _EXE + r"\s+publish\b", re.I),                 # 发包到公共仓库
    re.compile(r"\btwine" + _EXE + r"\s+upload\b|\bdocker" + _EXE + r"\s+push\b", re.I),  # 发 Python 包 / 推镜像
    re.compile(r"\bgh" + _EXE + r"\s+release\s+(?:create|upload)\b", re.I),             # 发版本 / 传发布附件
]
_SYSTEM_CHANGE = [  # 改系统设置：服务 / 注册表 / 防火墙 / 计划任务 / 账号口令 / 分区挂载 / 系统级环境
    re.compile(r"\b(?:systemctl|service)\b\s+[\w.@-]*\s*\b(?:start|stop|restart|disable|mask)\b", re.I),
    re.compile(r"\b(?:sc|net1?)" + _EXE + r"\s+(?:\\\\\S+\s+)?(?:start|stop|delete|config)\b", re.I),  # Windows 服务（sc \\主机 … 是管别的电脑上的）
    re.compile(r"\bsc" + _EXE + r"\s+(?:\\\\\S+\s+)?(?:create|failure|failureflag|sdset|description|triggerinfo|sidtype|privs|pause|continue|control)(?=\s|$)", re.I),
    re.compile(r"\breg" + _EXE + r"\s+(?:add|delete|import)\b|\bregedit\b", re.I),     # 注册表
    re.compile(r"\b(?:iptables|nft|nftables|ufw)\b", re.I),                         # 防火墙(*nix)
    re.compile(r"\bnetsh" + _EXE + r"\s+(?:advfirewall|firewall|interface|wlan)\b", re.I),     # 网络 / 防火墙(Win)
    re.compile(r"\bnetsh" + _EXE + r"\s+(?:int|winhttp|winsock|http)\b[^\n;&|]*\s(?:set|add|delete|reset|import)\b", re.I),  # int 是 interface 的简写；只看的（show）不问
    re.compile(r"\bbcdedit" + _EXE + r"[^\n;&|]*?\s[/-](?:set|delete\w*|import|create|copy|default|timeout|displayorder|bootsequence|toolsdisplayorder|debug|ems|bootems|bootdebug)\b", re.I),  # 启动项配置；/enum、/export 只看不改
    re.compile(r"\bvssadmin" + _EXE + r"\s+(?:delete|resize)\b|\bwbadmin" + _EXE + r"\s+(?:delete|disable)\b"
               r"|\bwmic" + _EXE + r"\s+(?:/\S+\s+)*shadowcopy\b[^\n;&|]*\sdelete\b", re.I),  # 删系统还原点 / 备份
    re.compile(r"\bdism" + _EXE + r"[^\n;&|]*?\s[/-](?:(?:enable|disable)-feature|(?:add|remove)-(?:package|capability|driver|provisionedappxpackage))\b"
               r"|\b(?:Enable|Disable)-WindowsOptionalFeature\b|\b(?:Add|Remove)-WindowsCapability\b", re.I),  # Windows 功能的开关
    re.compile(r"\bpowercfg" + _EXE + r"[^\n;&|]*?\s[/-](?:h|hibernate|x|change|s|setactive|d|delete|import|set[ad]cvalueindex|restoredefaultschemes)\b", re.I),  # 电源；/list、/query、/a 只看不改
    re.compile(r"\bSet-DnsClient\w*|\b(?:New|Set|Remove)-Net(?:IPAddress|Route)\b", re.I),  # PowerShell 改网络
    re.compile(r"\b(?:schtasks|crontab)\b|\bat\s+\d", re.I),                         # 计划任务 / 自启（可被滥用做持久化）
    # —— 账号 / 磁盘 / 挂载：改系统状态或抹数据，交互先确认、无人值守默认拒（同 #262 一种活：整类副作用命令原先漏成 ok）——
    re.compile(r"\b(?:useradd|adduser|userdel|deluser|usermod|groupadd|groupdel|groupmod|gpasswd|chpasswd)\b", re.I),  # 增删改账号 / 用户组 / 批量改口令（user-addon 等因 - 断词、useradd 因连写要求，皆不误伤）
    _rules.requires(r"(?:^|[;&|]\s*|\bsudo\s+)(?:\S*/)?", r"passwd\b"),                  # 改口令：passwd 锚到命令位（行首 / 串接后 / sudo 后，允带路径前缀如 /usr/bin/passwd），不误伤把 /etc/passwd 当数据文件读的 cat / grep 等只读用法
    re.compile(r"\b(?:New|Set|Remove|Rename|Enable|Disable)-LocalUser\b|\b(?:New|Set|Remove|Rename)-LocalGroup\b|\b(?:Add|Remove)-LocalGroupMember\b", re.I),  # PowerShell 改账号 / 用户组
    re.compile(r"\bnet1?" + _EXE + r"\s+(?:user|localgroup|group|accounts)\b", re.I),  # Windows 账号 / 组 / 口令策略（net start/stop/delete/config 由上面服务规则管，这条专管账号面、互补不重叠）
    re.compile(r"\b(?:fdisk|cfdisk|sfdisk|gdisk|sgdisk|parted|partprobe)\b", re.I), # 磁盘分区编辑（毁分区表 / 改布局；裸盘抹写归灾难级、已先于此被拦）
    re.compile(r"\b(?:mount|umount|swapon|swapoff)\b", re.I),                       # 挂载 / 卸载文件系统 / 交换区（改系统状态；/mnt 路径名不含 mount 整词、不误伤 ls /mnt/...）
    re.compile(r"\b(?:Start|Stop|Restart|Set|New|Remove|Suspend|Resume)-Service\b", re.I),  # PowerShell 改服务
    re.compile(r"\b(?:Set|New|Remove|Rename|Copy|Move)-Item(?:Property)?\b[^\n]*(?:\bHK(?:LM|CU|CR|U|CC):|Registry::)", re.I),  # PowerShell 改注册表
    re.compile(r"\b(?:Register|Unregister|Set|Enable|Disable)-ScheduledTask\b", re.I),  # PowerShell 计划任务（持久化）
    re.compile(r"\b(?:New|Set|Remove|Enable|Disable)-NetFirewallRule\b|\b(?:Set|Add)-MpPreference\b", re.I),  # 防火墙 / 杀毒设置
    re.compile(r"\bsetx\b|\bSet-ExecutionPolicy\b", re.I),                             # 永久环境变量 / 脚本执行策略
]
_PLAN_CONFIRM_KINDS = ((_EGRESS, "往外发数据"), (_PUBLISH, "对外发布（推到远端 / 发包）"), (_SYSTEM_CHANGE, "改系统设置"))


_PLAN_CHECKS = tuple((_rules.combined(group), name) for group, name in _PLAN_CONFIRM_KINDS)



def plan_confirm_kind(command: str, cwd: str | None = None, windows: bool | None = None) -> str:
    """挂着步骤计划也要当场确认的那几类：命中回类名（给确认卡说清为什么这次还要点），否则回空串。
    macOS / Linux 自己的命令（launchctl、systemctl enable、sudo、往 /etc 重定向…）按拆好的词认，规则在 cmdrules。"""
    return CommandCheck(command, cwd, windows, _reuse=False).plan_confirm_kind()


# 危险但合法（§7.2）：不至于毁机器，但有**破坏性 / 副作用 / 持久化**——交互会话应**先确认再做**，
# 无人值守的定时任务会话**默认直接拒**（§2.6 / §7.2）。与 _CATASTROPHIC 分工：那边是"任何模式都禁"的灾难级，
# 这边是"要先问一句"的有副作用级。刻意保守：宁可多确认一次，不漏放一条会改/会删/会外发的命令。
_DANGEROUS = [
    re.compile(r"\b(?:rm|unlink|shred)\b", re.I),                                   # *nix 删 / 粉碎文件
    re.compile(r"\b(?:del|erase|rd|rmdir)\b", re.I),                                # cmd 删
    re.compile(r"\b(?:Remove-Item|Clear-Content)\b", re.I),                         # PS 删 / 清空
    re.compile(r"\b(?:mv|move|rename|ren)\b", re.I),                                # 移动 / 改名 / 覆盖
    re.compile(r"\b(?:Move-Item|Rename-Item)\b", re.I),
    re.compile(r"\b(?:kill|killall|pkill|taskkill)\b|\bStop-Process\b", re.I),      # 杀进程
    re.compile(r"\b(?:chmod|chown|chgrp|icacls|cacls|attrib|takeown|setfacl|chattr|chflags)\b", re.I),     # 改权限 / 属性 / 属主
    _rules.requires(r"\bfind\b[^\n]*", r"\s-(?:delete\b|(?:exec|execdir|ok|okdir)\s+(?:\S*/)?(?:rm|shred|unlink|srm)\b)"),  # find 边找边删
    re.compile(r"\b(?:apt|apt-get|yum|dnf|pacman|zypper|brew|choco|winget|snap)" + _EXE +  # 装 / 卸 / 升级软件
               r"\s+[\w-]*\s*\b(?:install|remove|uninstall|upgrade|purge)\b", re.I),
    re.compile(r"\bpip\d?" + _EXE + r"\s+(?:install|uninstall)\b", re.I),
    re.compile(r"\bnpm" + _EXE + r"\s+(?:install|i|un|uninstall|update)\b[^\n]*\s-g\b", re.I),  # 全局装包
    # git 破坏性子命令（丢提交 / 抹工作区改动 / 强删分支 / 对外推送）：交互先确认、无人值守默认拒。
    # 原写法把整组用一个**尾部 \b** 收口——那个 \b 落在变长 token 后面，一旦「后一个字符仍是单词字符」就失配，
    # 与本文件 line 162「> /dev/sd\b 卡在 sd|a 之间＝形同虚设」是同一类 **\b-半途-卡词** 缺陷：
    #   · clean\s+-[a-z]*f\b  在 -fd 的 f|d 之间失配 → 漏掉最常用的 git clean -fd / -fdx / --force（-df 反倒侥幸命中）；
    #   · checkout\s+--\b     -- 后跟空格无词界 → git checkout -- <路径> 从未命中，且原就没覆盖 git checkout . / git restore。
    # 改为**每个子式各自收口、不再共用尾部 \b**（push/reset --hard/branch -D 行为逐字保持，仅补齐 clean/checkout/restore）：
    re.compile(
        r"\bgit" + _EXE + r"\s+(?:"
        r"reset\s+--hard\b"                        # 硬重置：丢提交 + 工作区改动（push 已拆到 _PUBLISH 单列·并集等价）
        r"|clean\b[^\n]*\s(?:-[a-z]*f|--force)"    # git clean 力删未跟踪：-f/-fd/-df/-fdx/--force（不再被尾 \b 卡在 -fd 的 f|d 之间）
        r"|checkout\s+(?:--|\.)"                    # checkout --（含 --theirs/--ours）/ -- <路径> / checkout . ：丢弃工作区改动
        r"|checkout\b[^\n]*\s--(?:\s|$)"            # checkout <提交> -- <路径>：从别处签出覆盖工作区（-- 路径分隔符恒是破坏性）
        r"|restore\b"                              # git restore：现代等价物，默认丢弃工作区改动
        r"|branch\s+-D\b"                          # 强制删分支
        r")",
        re.I,
    ),  # git 破坏性
    re.compile(r"\b(?:dd|truncate)\b", re.I),                                       # dd 覆写文件 / truncate 截断清空（裸盘 dd 已属灾难、先于此被拦；add / addon 因词界不误伤）
    *_EGRESS,  # ↓ 三组原样并回（挂着计划时这三组仍要当场确认，见 plan_confirm_kind）
    *_PUBLISH,
    *_SYSTEM_CHANGE,
]


_DANGEROUS_CHECKS = _rules.combined(_DANGEROUS)



def classify_command(command: str, cwd: str | None = None, windows: bool | None = None) -> str:
    """把命令按风险分三档（供终端 / 代码执行能力分级处理，§7.1 / §7.2）：
      'catastrophic' —— 任何模式都拒（§7.1：删根 / 抹盘 / 关机 / fork 炸弹…）；
      'dangerous'    —— 有副作用 / 破坏性 / 持久化：交互会话**先确认再做**、无人值守默认拒（§7.2）；
      'ok'           —— 未命中以上红线（**仍受总开关 / 受管根 / 审计约束**；'ok' 不等于"绝对安全"——shell 极灵活，
                        所以执行类能力始终默认关、仅管理员可开，见 §7.9）。
    顺序：先 catastrophic、再 dangerous、否则 ok。"""
    return CommandCheck(command, cwd, windows).classify()


def is_dangerous_command(command: str, cwd: str | None = None, windows: bool | None = None) -> bool:
    """是否「危险但合法、需确认」（§7.2）。等价于 classify_command()=='dangerous'。"""
    return classify_command(command, cwd, windows) == "dangerous"


# 混淆执行（用户 2026-08-11）：把**隐藏 / 动态取来的**内容喂给解释器执行——静态黑名单看不见真正要跑什么，
# 于是危险 payload 能藏在 base64 / 远程下载内容里，绕过 catastrophic / dangerous 检测（经典：
# `echo <b64> | base64 -d | sh`、`curl x | sh`、`wget -O- x | bash`、`powershell -EncodedCommand …`、`iex(...)`、`eval "$(...)"`）。
# 这类**绝不该在编程计划里免确认直跑**（编程流对危险但合法的命令是免确认的，见 tools.tool_run_command）：一律至少按
# 「危险·需确认」处理（有人当场确认才跑、无人值守拒）。与"可见的" `bash build.sh` / `node -e '写死的代码'` 明确区分——
# 后者代码就在命令行里、可审计，仍可在编程流里正常跑；这里只逮"内容不可见 / 先解码或下载再执行"的混淆型。
# 管道后面、解释器前面可以夹着的：sudo / env 之类的一层和它的开关、X=值、以及 /bin/ 这样的路径。
# 三种平着列，不套两层重复：套着写时「sudo A=1 sudo A=1 …」每多一节回溯就翻一倍，几十节就把引擎卡死。
# 这里只是底线；timeout、xargs、setsid 这些包装和更细的判断在 cmdrules.pipes_into_interpreter（包装名单只有 shellscan 那一份）。
_PIPE_TO = r"\|&?\s*(?:(?:sudo|doas|env|nohup|exec|command|time|nice|-\S+|\w+=\S*)\s+)*(?:[^\s|;&\"']*/)?"
# 下载来的东西直接执行（底线；对外用 runs_download）
DOWNLOAD_EXEC = [
    _rules.requires(r"(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)\b[^\n|]*", _PIPE_TO,
               r"(?:sh|bash|zsh|dash|ash|ksh|fish|python\d?|node|perl|ruby|php|iex|invoke-expression|cmd|powershell|pwsh)\b"),
    # bash <(curl …)、source <(curl …)、python3 <(curl …)
    _rules.requires(r"(?:\b(?:bash|sh|zsh|dash|ksh|fish|python\d?|node|perl|ruby|php|source)\b|(?:^|[\s;&|])\.)[^\n]*", r"<\(\s*(?:sudo\s+)?(?:curl|wget)\b"),
    # bash -c "$(curl …)"、sh -c "`wget …`"、python3 -c "$(curl …)"
    _rules.requires(r"\b(?:bash|sh|zsh|dash|ksh|fish|python\d?|node|perl|ruby|php|eval)\b[^\n]*", r"(?:\$\(|`)\s*(?:sudo\s+)?(?:curl|wget)\b"),
    # 只看离关键词最近的那个左括号（中间不许再有括号）：和「前面随便哪个左括号」是一回事，少一层回溯
    _rules.requires(r"\biex\b[^\n]*", r"\([^\n()]*(?:iwr|invoke-webrequest|downloadstring|new-object\s+net\.webclient)"),
]
_OBFUSCATED_EXEC = [
    *DOWNLOAD_EXEC,
    # ① 把 stdin（可能是解码 / 下载来的内容）灌进 shell 解释器执行：| sh、| bash、| zsh…（含粘连 |sh、带旗 | bash -s、中间夹着 sudo / env 的）。
    re.compile(_PIPE_TO + r"(?:sh|bash|zsh|dash|ash|ksh|fish|pwsh|powershell|cmd)\b", re.I),
    # ② 解码后管道进**任意**解释器执行（base64 -d|python…）：源是取内容、汇是跑内容。
    _rules.requires(r"\b(?:curl|wget|base64|openssl|xxd|certutil|iconv)\b[^\n|]*", _PIPE_TO,
               r"(?:sh|bash|zsh|dash|ash|ksh|fish|pwsh|powershell|cmd|python3?|node|perl|ruby|php)\b"),
    # ③ PowerShell 跑 base64 编码命令：-EncodedCommand / -enc / -ec（真正要跑的是 base64、静态完全看不见）。
    _rules.requires(r"(?:^|\s)", "-e", r"(?:nc|c|ncodedcommand)\b"),
    # ④ 动态求值一段字符串：Invoke-Expression / iex（PowerShell 把字符串当代码跑）。
    re.compile(r"\b(?:Invoke-Expression|iex)\b", re.I),
    # ⑤ shell eval 一段命令替换 / 变量：eval "$(...)"、eval `...`、eval $VAR（把动态内容当命令执行）。
    re.compile(r"\beval\b[^\n]*(?:\$\(|`|\"\$|\$\{?[A-Za-z_])"),
]


_OBFUSCATED_CHECKS = _rules.combined(_OBFUSCATED_EXEC)


# 编译已完成。只发布只读索引，内层词表和分支也都是元组。
_REQUIRED = MappingProxyType(_rules.required)
_BRANCHES = MappingProxyType(_rules.branches)
del _rules


def runs_download(command: str, windows: bool | None = None) -> bool:
    """命令是不是把下载来的东西直接交给外壳或解释器跑。终端那道闸和「代人打字」（csafety）共用这一个。"""
    from . import cmdrules

    return _matches(command or "", DOWNLOAD_EXEC) or cmdrules.pipes_into_interpreter(command, downloaded=True, windows=windows)


def is_obfuscated_exec(command: str, windows: bool | None = None) -> bool:
    """命令是否把**隐藏 / 动态取来的**内容喂给解释器执行（base64 解码后 | sh、curl|sh、-EncodedCommand、iex、eval $()…）。
    静态黑名单看不见真正要跑的东西，故这类绝不在编程计划里免确认直跑——一律至少走「危险·需确认」（见 classify_command）。"""
    from . import cmdrules

    return _matches(command or "", _OBFUSCATED_CHECKS) or cmdrules.pipes_into_interpreter(command, windows=windows)


# 只读 / 安全白名单（§7.2 配套）：在"危险动作确认闭环"上线前，终端只**自动执行**明确只读 / 无副作用的单条命令，
# 其余（会改 / 删 / 跑代码 / 读文件内容 / 对外发）一律按需确认、不自动跑。**白名单式、刻意从严**：拿不准就 False（→ 走确认）。
# 关键：① 不含 shell 串接 / 重定向 / 命令替换元字符（防 `a; rm -rf`、`a && b`、`echo $(rm)`、`> 覆盖` 这类链式 / 注入）；
#      ② 首个可执行名在只读白名单内；③ 能跑任意代码的解释器（python/node/npm/pip…）只放行版本 / 列表查询。
# **刻意不含**读取文件内容的命令（cat/type/head/tail/grep…）——读文件走 read_file 工具（带敏感黑名单），别用 shell 绕过泄密。
_SHELL_META = re.compile(r"[;&|<>`]|\$\(")
# 变量展开泄密闸（与 _SHELL_META 禁 $() 命令替换同一条防线、守本节"不泄环境变量"承诺）：命令里引用环境 / shell
# 变量时，shell 会先把变量值（可能是 OPENAI_API_KEY 等密钥）展开进命令行、随即打进 stdout/stderr 外泄——这类
# 不自动跑、走确认。拆两支：$ 形态（$NAME / ${..} / $env:NAME）对所有只读命令都拦（它们本无需 $ 展开）；%NAME%
# 形态只对非 git 命令拦——git 的 %ae%/%an%/%H% 是"提交字段"占位符（读的是仓库、不是环境变量），豁免以免误伤
# git log --format=%ae%n 这类正常只读用法（$ 形态仍对 git 生效，堵住 git log --format=$SECRET 的展开泄密）。
_VAR_DOLLAR = re.compile(r"\$\{|\$[A-Za-z_]")           # bash / PowerShell：$NAME、${..}、$env:NAME
_VAR_PERCENT = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")  # cmd：成对 %NAME%（避免误伤 50% / --format=%h 单占位）
_READONLY_BASE = {
    "ls", "dir", "pwd", "whoami", "hostname", "date", "ver", "uname",
    "tree", "echo", "where", "which",
    # 只读系统 / 进程 / 网络 / 磁盘诊断（无写子命令、不读文件内容、不泄环境变量）——让 AI 能查"在跑什么/网络/磁盘/系统信息"：
    "systeminfo", "tasklist", "ps", "netstat", "getmac", "nslookup",
    "uptime", "df", "free", "du", "nproc", "lscpu", "lsblk", "sw_vers", "vmstat", "vm_stat", "arch", "id", "groups",
    "ipconfig", "ifconfig",  # 仅放行只读查看（下面按子命令挡掉 /release /renew、down/up 等会动网络的）
    "git", "python", "python3", "node", "npm", "pip", "pip3", "java", "go", "dotnet",
}


_SYSTEM_BIN_DIRS = {"/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/opt/homebrew/bin"}

_GIT_ALWAYS_READ = {
    "status", "log", "diff", "show", "rev-parse", "describe", "ls-files",
    "shortlog", "rev-list", "for-each-ref", "blame", "whatchanged",
    "cat-file", "merge-base", "name-rev",
}
_GIT_UNSAFE_OPTIONS = {
    "--output", "--ext-diff", "--textconv", "--filters", "--paginate", "--pager",
    "--show-signature", "--verify-signatures", "--exec-path", "--config-env", "--exec", "--ext-cmd",
}
_GIT_SAFE_OPTIONS = {
    "--no-pager", "--no-ext-diff", "--no-textconv", "--no-filters", "--no-show-signature",
    "--color", "--no-color", "--color-moved", "--no-color-moved", "--color-moved-ws",
    "--stat", "--shortstat", "--numstat", "--summary", "--name-only", "--name-status", "--patch", "--raw",
    "--cached", "--staged", "--no-index", "--exit-code", "--quiet", "--compact-summary", "--check",
    "--oneline", "--abbrev-commit", "--no-abbrev-commit", "--abbrev", "--no-abbrev",
    "--pretty", "--format", "--decorate", "--no-decorate", "--decorate-refs", "--decorate-refs-exclude", "--date", "--encoding",
    "--follow", "--no-follow", "--first-parent", "--exclude-first-parent-only", "--full-history", "--simplify-merges",
    "--simplify-by-decoration", "--sparse", "--dense", "--all", "--branches", "--tags", "--remotes", "--glob", "--exclude",
    "--max-count", "--skip", "--since", "--after", "--until", "--before", "--author", "--committer", "--grep", "--grep-reflog",
    "--all-match", "--invert-grep", "--regexp-ignore-case", "--basic-regexp", "--extended-regexp", "--fixed-strings", "--perl-regexp",
    "--no-merges", "--merges", "--merge", "--no-merge", "--min-parents", "--max-parents", "--no-min-parents", "--no-max-parents",
    "--not", "--left-right", "--cherry", "--cherry-mark", "--cherry-pick", "--left-only", "--right-only", "--boundary",
    "--reverse", "--no-reverse", "--date-order", "--author-date-order", "--topo-order", "--graph", "--parents", "--children",
    "--objects", "--objects-edge", "--objects-edge-aggressive", "--no-objects", "--object-names", "--no-object-names",
    "--stdin", "--ignore-missing", "--bisect", "--reflog", "--walk-reflogs", "--no-walk-reflogs", "--alternate-refs", "--single-worktree",
    "--ignore-space-change", "--ignore-all-space", "--ignore-blank-lines", "--ignore-space-at-eol", "--ignore-cr-at-eol",
    "--unified", "--inter-hunk-context", "--function-context", "--word-diff", "--word-diff-regex",
    "--minimal", "--patience", "--histogram", "--diff-algorithm", "--anchored", "--diff-filter",
    "--relative", "--no-relative", "--text", "--no-text", "--binary", "--full-index",
    "--src-prefix", "--dst-prefix", "--no-prefix", "--default-prefix", "--line-prefix",
    "--no-renames", "--find-renames", "--find-copies", "--find-copies-harder", "--irreversible-delete",
    "--submodule", "--ignore-submodules", "--no-ignore-submodules", "--ita-visible-in-index", "--ita-invisible-in-index",
    "--cc", "--combined-all-paths", "--remerge-diff", "--show-notes", "--no-notes", "--notes", "--standard-notes",
    "--no-standard-notes", "--signoff", "--no-signoff", "--use-mailmap", "--no-use-mailmap", "--mailmap", "--no-mailmap",
    "--log-size", "--no-log-size", "--source", "--no-source", "--show-linear-break", "--show-pulls",
    "--short", "--branch", "--porcelain", "--long", "--verbose", "--untracked-files", "--ignored", "--no-ignored",
    "--show-stash", "--no-show-stash", "--ahead-behind", "--no-ahead-behind", "--renames",
    "--verify", "--symbolic", "--symbolic-full-name", "--abbrev-ref", "--absolute-git-dir", "--git-dir", "--git-common-dir",
    "--show-toplevel", "--show-prefix", "--show-cdup", "--is-inside-work-tree", "--is-inside-git-dir", "--is-bare-repository",
    "--is-shallow-repository", "--resolve-git-dir", "--git-path", "--show-object-format", "--show-ref-format", "--local-env-vars",
    "--path-format", "--default", "--disambiguate", "--exclude-hidden", "--deleted", "--modified", "--others", "--stage",
    "--unmerged", "--killed", "--tag", "--with-tree", "--full-name", "--recurse-submodules", "--debug", "--exclude-from",
    "--exclude-per-directory", "--exclude-standard", "--error-unmatch", "--contains", "--candidates", "--exact-match",
    "--match", "--always", "--broken", "--dirty", "--no-dirty", "--count", "--shell", "--perl", "--python", "--tcl",
    "--points-at", "--merged", "--no-merged", "--no-contains", "--omit-empty", "--ignore-case", "--line-porcelain",
    "--incremental", "--show-name", "--show-number", "--show-email", "--show-stats", "--ignore-rev", "--ignore-revs-file",
    "--color-lines", "--color-by-age", "--progress", "--no-progress", "--contents", "--batch", "--batch-check",
    "--batch-command", "--batch-all-objects", "--unordered", "--buffer", "--no-buffer", "--follow-symlinks", "--path",
    "--octopus", "--independent", "--is-ancestor", "--fork-point", "--numbered", "--summary", "--email", "--group",
    "--refs", "--no-undefined", "--annotate-stdin",
}


def _git_dangerous_arg(arg):
    return arg.lower().split("=", 1)[0] in _GIT_UNSAFE_OPTIONS


def _git_safe_always_args(args):
    options = True
    for arg in args:
        low = arg.lower()
        if options and arg == "--":
            options = False
            continue
        if not options or not arg.startswith("-"):
            continue
        if _git_dangerous_arg(arg):
            return False
        if low.split("=", 1)[0] in _GIT_SAFE_OPTIONS:
            continue
        if (re.fullmatch(r"-[A-Za-z]", arg) or re.fullmatch(r"-[A-Za-z]\d+%?", arg)
                or re.fullmatch(r"-\d+", arg)):
            continue
        if re.match(r"^-[SGIL].+", arg):
            continue
        return False
    return True


def _git_is_readonly(gargs):
    """只放行只读子命令及安全参数子集；写文件、外部 helper/pager/textconv 与配置注入一律退出自动快路。"""
    if not gargs:
        return True
    i = 0
    while i < len(gargs):
        arg = gargs[i]
        low = arg.lower()
        if not arg.startswith("-"):
            break
        if arg in ("-P", "--no-pager", "--no-replace-objects", "--literal-env", "--no-optional-locks", "--bare"):
            i += 1
            continue
        if (arg == "-p" or low in ("--paginate", "--exec-path", "--config-env")
                or low.startswith("--config-env=") or low.startswith("--exec-path=")
                or (arg.startswith("-c") and not arg.startswith("--"))):
            return False
        if arg == "-C" or low in ("--git-dir", "--work-tree"):
            if i + 1 >= len(gargs):
                return False
            i += 2
            continue
        if low.startswith(("--git-dir=", "--work-tree=")):
            i += 1
            continue
        if low in ("--version", "--help") and i + 1 == len(gargs):
            return True
        return False
    if i >= len(gargs):
        return True
    sub = gargs[i].lower()
    args = gargs[i + 1:]
    option_args = args[:args.index("--")] if "--" in args else args
    if any(_git_dangerous_arg(a) for a in option_args):
        return False
    if sub in _GIT_ALWAYS_READ:
        return _git_safe_always_args(args)
    rest = [a.lower() for a in args]
    if sub == "branch":
        _read = {"-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv",
                 "--verbose", "--show-current", "--merged", "--no-merged",
                 "-q", "--quiet", "--color", "--no-color", "--sort", "--format",
                 "--column", "--no-column", "-i", "--ignore-case"}
        for a in rest:
            if not a.startswith("-"):
                return False
            if a.split("=", 1)[0] not in _read:
                return False
        return True
    if sub == "tag":
        _read = {"-l", "--list", "--contains", "--no-contains", "--merged",
                 "--no-merged", "--points-at", "--sort", "--format", "--column",
                 "--no-column", "--color", "--no-color", "-i", "--ignore-case", "-q"}
        for a in rest:
            if re.fullmatch(r"-n\d*", a):
                continue
            if not a.startswith("-"):
                return False
            if a.split("=", 1)[0] not in _read:
                return False
        return True
    if sub == "remote":
        if not rest:
            return True
        return rest[0] in ("-v", "--verbose", "show", "get-url")
    if sub == "reflog":
        return (not rest) or rest[0] == "show"
    if sub == "stash":
        return bool(rest) and rest[0] in ("list", "show")
    if sub == "config":
        return bool(rest) and rest[0] in ("--get", "--list", "-l")
    if sub == "symbolic-ref":
        if "-d" in rest or "--delete" in rest:
            return False
        return len([a for a in rest if not a.startswith("-")]) <= 1
    return False


def is_readonly_safe(command: str) -> bool:
    """命令是否"明确只读 / 安全、可在无确认时自动执行"（白名单式、从严；拿不准返回 False → 走确认）。
    用于终端能力在"危险动作确认闭环"上线前的安全执行门：只有它返回 True 才自动跑，其余一律按需确认。"""
    cmd = (command or "").strip()
    if not cmd or "\n" in cmd:
        return False
    if _SHELL_META.search(cmd):  # 含串接 / 重定向 / 替换 → 不自动跑（防链式注入）
        return False
    parts = cmd.split()
    base = parts[0].replace("\\", "/").rsplit("/", 1)[-1].lower()
    if base.endswith(".exe"):
        base = base[:-4]
    if base not in _READONLY_BASE:
        return False
    # 带路径的写法认的是「那个文件」，不是名字：./ls、bin/git 可能是工作区里随便一个同名脚本，不能当系统自带的只读命令直接跑。
    where = parts[0].replace("\\", "/").rpartition("/")[0]
    if where or parts[0].startswith("/"):
        if not re.match(r"^[A-Za-z]:/", where + "/") and where not in _SYSTEM_BIN_DIRS:
            return False
    # 变量展开泄密闸：白名单命令也不能借 shell 变量展开把密钥打进输出（见上方 _VAR_DOLLAR / _VAR_PERCENT 注释）。
    if _VAR_DOLLAR.search(cmd):
        return False                                    # $NAME / ${..} / $env: → 走确认（含 git，堵 --format=$SECRET）
    if base != "git" and _VAR_PERCENT.search(cmd):
        return False                                    # %NAME% → 走确认（git 的 %ae% 提交占位符豁免、不误伤）
    if base == "ps":  # ps eww / ps auxe / ps -E 会把别的程序的环境变量（令牌、密钥）一起打出来
        from . import cmdrules

        return not cmdrules.ps_shows_env(parts[1:])
    if base == "arch":  # macOS 的 arch 带上参数就是「按这个架构去跑后面的程序」（arch -arm64 任意命令），只有光写 arch 才是查询
        return len(parts) == 1
    rest = " ".join(parts[1:]).strip().lower()
    if base in ("python", "python3", "java", "go", "dotnet"):
        return bool(re.match(r"^(-v|--version|version|-version)$", rest))  # 只放行查版本，绝不放行跑脚本 / -c
    if base == "node":
        if re.match(r"^(-v|--version|version|-version)$", rest):
            return True
        # node --check＝纯语法解析、**不执行代码**（官方语义 syntax check without executing）——编程收尾验证的高频命令，
        # 不该走确认把任务卡死（用户 2026-07-31 真机：升级任务停在「node --check 待确认」）。只放行长形态 --check；
        # -c 短形态与 python 的「跑代码串」同形易混，刻意不放行。node -e / node 脚本.js 照样走确认（真执行）。
        return bool(re.match(r"^--check\s+\S", rest))
    if base == "npm":
        return bool(re.match(r"^(-v|--version|ls|list|view|outdated)\b", rest)) or rest == ""  # 不放行 run/install/exec
    if base in ("pip", "pip3"):
        return bool(re.match(r"^(-v|--version|-V|list|show|freeze)\b", rest)) or rest == ""  # 不放行 install/uninstall
    if base == "git":
        return _git_is_readonly(_command_tokens(cmd)[1:])
    if base == "ipconfig":
        return not re.search(r"/(release|renew|flushdns|registerdns|setclassid)", rest)  # 仅放行查看；动 DHCP/DNS 的拒
    if base == "ifconfig":
        # 无参 / -a（看全部）/ 只看某个接口名 → 放行；带 up/down/netmask/add… 这类**配置网络**的拒。
        return rest == "" or rest == "-a" or bool(re.fullmatch(r"[a-z0-9]+", rest))
    if base == "date":
        # 显示时间是读；-s/--set 改系统时钟、裸数字(BSD 设时形态如 010100002026) = 写 → 走确认（看与改分权，别靠命令名粗放）。
        if re.search(r"(^|\s)(-s\b|--set\b|--set=)", rest):
            return False
        if any(re.fullmatch(r"\d{8,}(\.\d{2})?", t) for t in parts[1:]):
            return False
        return True
    if base == "hostname":
        # 显示主机名 / IP / 域名（-f/--fqdn、-i/-I、-d、-s、-a…）是读；裸名 / -b / -F/--file = 设主机名 → 走确认。
        # 大小写敏感：-f 是 --fqdn（读），与设值用的 -F/--file 区分，别因粗匹配名字把「读 FQDN」也拦了。
        for tok in parts[1:]:
            if not tok.startswith("-"):
                return False  # 位置参数 = 新主机名（或 -F 的文件名）→ 设值 → 确认
            if tok in ("-b", "--boot", "-F", "--file"):
                return False  # 从默认 / 文件设主机名 → 确认
        return True
    if base == "tree":
        # 列目录树是读；-o FILE 把树写进文件（可覆盖已有文件）= 写 → 走确认。和别的开关连写（-ao FILE）也一样。
        if any(re.match(r"-[a-z]*o", t.strip("\"'").lower()) for t in parts[1:]):
            return False
        return True
    # 其余纯信息 / 列举命令（ls/dir/pwd/whoami/ver/uname/echo/where/which；
    #   systeminfo/tasklist/ps/netstat/getmac/nslookup/uptime/df/free/du/nproc/lscpu/lsblk/sw_vers/vmstat 纯读）
    return True
