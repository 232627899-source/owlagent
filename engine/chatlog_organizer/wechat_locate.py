"""
微信 PC 端聊天数据「自动定位」——零硬编码、跨电脑/用户/系统/版本自适应（只读探测）。

为什么要单独这一层：聊天数据库的「位置」和「结构」会随微信版本升级、不同电脑、不同
操作系统而变化。绝不能把任何一台机器的具体路径或某一版的目录结构写死。本模块只做一件
事——在当前这台机器上、用尽可能多的线索动态发现：
  · 数据根目录（注册表里用户自定义的保存路径 / 各版本默认位置，且兼容「文档」目录被搬家）
  · 当前账号的 profile 目录（靠「目录里是否真有数据库」判断，不靠固定的 wxid 名字）
  · 版本族（v4 = db_storage 新结构 / v3 = 旧 WeChat Files 结构）
  · 消息/联系人/会话三类库的真实文件（用扫描发现，不用写死的文件名清单）
  · 微信是否正在运行（取密钥的前提）

一旦遇到「找不到目录」或「结构不认识」，如实标注状态返回，绝不臆造路径、绝不假装成功。
本模块全程只读：只看目录是否存在、文件大小与修改时间，绝不打开任何数据库内容。
"""
from __future__ import annotations

import os
import re
import sys
import glob
import json
from dataclasses import dataclass, field, asdict
from typing import Optional

from owlagent_engine import platforminfo, procutil

# 整理聊天正文为什么在 macOS / Linux 上做不了（对话工具、面板、命令行共用这一句）
CHAT_TEXT_UNSUPPORTED = (
    "整理微信聊天正文目前只有 Windows 版能做：聊天库是加密的，要从正在运行的微信里取解密钥匙，这一步在 %s 上没有实现"
    "（系统默认也不让一个程序读另一个程序的内存）。可以改用「微信资料整理」（organize_materials，不需要钥匙）：把微信里收发过的图片、文档、"
    "音视频原件归集出来并抽成文字；也可以在微信里把要整理的消息复制出来，贴给我或存成文本文件，再交给我整理。"
)


def chat_text_supported() -> bool:
    return sys.platform == "win32"


# ── 平台客户端进程名（取密钥需要客户端在跑且已登录）──────────────────────────
# Weixin.exe = 微信 4.x 新版；WeChat.exe = 微信 3.x 旧版。
_CLIENT_PROCESSES = {
    "Weixin.exe": "v4",
    "WeChat.exe": "v3",
}


@dataclass
class DbInventory:
    """某账号下、按「扫描」发现的数据库文件清单（不依赖固定文件名）。"""
    message: list[str] = field(default_factory=list)   # 逐条消息库（v4 可能分片成多个）
    contact: list[str] = field(default_factory=list)   # 联系人库（还原备注名/昵称）
    session: list[str] = field(default_factory=list)   # 会话概要库
    others: list[str] = field(default_factory=list)    # 其余 db（留作排查，不一定用得上）


@dataclass
class Account:
    """一个登录账号的 profile 目录及其库清单。"""
    profile_dir: str
    version: str                 # "v4" | "v3"
    inventory: DbInventory
    latest_db_mtime: float = 0.0  # 该账号库文件的最近修改时间，用来挑「最近在用」的账号
    note: str = ""


@dataclass
class LocateResult:
    status: str                  # ok | client_not_running | no_data_dir | unknown_layout
    platform: str                # win32 | darwin | ...
    running_clients: list[dict] = field(default_factory=list)
    data_roots: list[str] = field(default_factory=list)
    accounts: list[Account] = field(default_factory=list)
    primary: Optional[Account] = None
    messages: list[str] = field(default_factory=list)  # 人类可读的过程说明/提示

    def to_dict(self) -> dict:
        d = asdict(self)
        return d


# ── 进程发现 ─────────────────────────────────────────────────────────────────
def running_clients() -> list[dict]:
    """列出正在运行的微信客户端进程（名字、pid、版本族、exe 路径）。零硬编码。"""
    if sys.platform != "win32":
        return []
    out: list[dict] = []
    try:
        raw = procutil.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, text=True, errors="ignore", timeout=30).stdout or ""
    except Exception:
        return out
    seen_pids: set[int] = set()
    for line in raw.splitlines():
        parts = [p.strip().strip('"') for p in line.split('","')]
        if len(parts) < 2:
            continue
        name = parts[0].strip().strip('"')
        ver = _CLIENT_PROCESSES.get(name)
        if not ver:
            continue
        try:
            pid = int(parts[1])
        except ValueError:
            continue
        if pid in seen_pids:
            continue
        seen_pids.add(pid)
        out.append({"name": name, "pid": pid, "version": ver, "exe": _exe_path_of(pid)})
    return out


def _exe_path_of(pid: int) -> str:
    """尽力取进程 exe 全路径（拿不到就空串，不报错）。"""
    if sys.platform != "win32":
        return ""
    try:
        ps = (
            f"(Get-Process -Id {pid} -ErrorAction SilentlyContinue).Path"
        )
        p = procutil.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, errors="ignore", timeout=30)
        return (p.stdout or "").strip()
    except Exception:
        return ""


# ── 目录线索 ─────────────────────────────────────────────────────────────────
def _documents_dir() -> str:
    """当前用户的「文档」真实目录（兼容文档被搬家：先查注册表 Shell Folders，再回落 ~/Documents）。"""
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders",
            ) as k:
                val, _ = winreg.QueryValueEx(k, "Personal")
                val = os.path.expandvars(val)
                if val and os.path.isdir(val):
                    return val
        except Exception:
            pass
    return os.path.join(os.path.expanduser("~"), "Documents")


def _posix_roots() -> tuple[list[str], list[str]]:
    """macOS / Linux 上微信存资料的位置 → (真有的目录, 有但系统不让看的目录)。

    只认目录名、不读内容。来源：macOS 版装在应用容器里（4.x 的 xwechat_files、旧版的应用支持目录）；Linux 版默认放「文档」，
    用 Flatpak 装的放在 ~/.var/app 下。没在真机上逐一核对过所有版本，认不出时请用户直接给文件夹。"""
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        box = os.path.join(home, "Library", "Containers", "com.tencent.xinWeChat", "Data")
        cands = [os.path.join(box, "Documents", "xwechat_files"),
                 os.path.join(box, "Library", "Application Support", "com.tencent.xinWeChat"),
                 os.path.join(home, "Documents", "xwechat_files")]
        gates = [box]
    else:
        docs = [_xdg_documents(home), os.path.join(home, "Documents"), os.path.join(home, "文档")]
        docs += glob.glob(os.path.join(home, ".var", "app", "*[wW]e[cC]hat*", "*ocuments")) + [os.path.join(home, ".xwechat")]
        cands = [os.path.join(d, "xwechat_files") for d in docs if d]
        gates = []
    found, denied = [], []
    for d in dict.fromkeys(cands + gates):
        try:
            os.listdir(d)
        except PermissionError:
            denied.append(d)
        except OSError:
            continue
        else:
            if d not in gates and os.path.realpath(d) not in [os.path.realpath(x) for x in found]:
                found.append(d)
    return found, denied


def _xdg_documents(home: str) -> str:
    """Linux 桌面把「文档」放在哪（中文系统里常是 ~/文档），按桌面规范的配置文件读。"""
    try:
        with open(os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config"), "user-dirs.dirs"), encoding="utf-8") as fh:
            m = re.search(r'^XDG_DOCUMENTS_DIR="(.*)"', fh.read(), re.M)
        return os.path.normpath(m.group(1).replace("$HOME", home)) if m and m.group(1) else ""
    except (OSError, UnicodeDecodeError):
        return ""


def _registry_save_paths() -> list[str]:
    """读注册表里用户「自定义的聊天保存路径」（3.x / 4.x 都尝试；空则跳过）。"""
    roots: list[str] = []
    if sys.platform != "win32":
        return roots
    try:
        import winreg
    except Exception:
        return roots
    # 只读「聊天保存路径」，不读 InstallPath（那是程序安装目录、不是数据目录）。
    keys = [
        (winreg.HKEY_CURRENT_USER, r"Software\Tencent\WeChat", "FileSavePath"),
        (winreg.HKEY_CURRENT_USER, r"Software\Tencent\Weixin", "FileSavePath"),
    ]
    for hive, path, name in keys:
        try:
            with winreg.OpenKey(hive, path) as k:
                val, _ = winreg.QueryValueEx(k, name)
                val = os.path.expandvars(str(val)).strip()
                # 微信里这个值常被设成字面量 "MyDocument:"，表示「就放文档目录」。
                if not val or val.lower().startswith("mydocument"):
                    continue
                if os.path.isdir(val):
                    roots.append(val)
        except Exception:
            continue
    return roots


def candidate_roots() -> list[str]:
    """汇总所有可能的「数据根目录」候选，去重、只留真实存在的。全部动态推导，无写死路径。"""
    docs = _documents_dir()
    cands: list[str] = []
    cands.extend(_registry_save_paths())          # 用户自定义优先
    cands.append(os.path.join(docs, "xwechat_files"))   # 4.x 默认
    cands.append(os.path.join(docs, "WeChat Files"))    # 3.x 默认
    # 自定义保存路径下，微信仍会建 xwechat_files / WeChat Files 子目录
    for r in list(cands):
        cands.append(os.path.join(r, "xwechat_files"))
        cands.append(os.path.join(r, "WeChat Files"))
    seen: set[str] = set()
    roots: list[str] = []
    for c in cands:
        c = os.path.normpath(c)
        key = c.lower()
        if key in seen:
            continue
        seen.add(key)
        if os.path.isdir(c):
            roots.append(c)
    return roots


# ── 账号与库的「结构自适应」发现 ─────────────────────────────────────────────
def _scan_v4_account(profile: str) -> Optional[Account]:
    """v4：profile 下有 db_storage 即认定为账号，库文件用扫描发现（不依赖固定文件名）。

    message 文件夹里混着正文库与「全文检索索引/媒体/资源」等非正文库，这里只把真正的
    聊天正文库（message_<N>.db、biz_message_<N>.db）收进 message，其余统统进 others。
    更稳妥的「按表结构判定是不是正文库」由解密后的提取层再做一道，本层只做名义分类。
    """
    db_root = os.path.join(profile, "db_storage")
    if not os.path.isdir(db_root):
        return None
    inv = DbInventory()
    latest = 0.0
    # 正文库：message_0.db 这类；biz_message_*.db 是公众号消息，也算正文来源。
    content_re = re.compile(r"^(?:biz_)?message_\d+\.db$", re.I)
    for f in glob.glob(os.path.join(db_root, "message", "*.db")):
        if content_re.match(os.path.basename(f)):
            inv.message.append(f)
            try:
                latest = max(latest, os.path.getmtime(f))
            except OSError:
                pass
        else:
            inv.others.append(f)  # fts 索引 / media / resource 等，非正文
    for f in glob.glob(os.path.join(db_root, "contact", "*.db")):
        inv.contact.append(f)
    for f in glob.glob(os.path.join(db_root, "session", "*.db")):
        inv.session.append(f)
    # 其它 db 子目录里的库（留作排查，不强依赖）
    known = set(inv.message) | set(inv.contact) | set(inv.session) | set(inv.others)
    for f in glob.glob(os.path.join(db_root, "*", "*.db")):
        if f not in known:
            inv.others.append(f)
    if not inv.message:
        return None
    return Account(profile_dir=profile, version="v4", inventory=inv, latest_db_mtime=latest)


def _scan_v3_account(profile: str) -> Optional[Account]:
    """v3：profile 下有 Msg 目录且能扫到 MSG*.db / MicroMsg.db 即认定为账号。"""
    msg_root = os.path.join(profile, "Msg")
    if not os.path.isdir(msg_root):
        return None
    inv = DbInventory()
    latest = 0.0
    for f in glob.glob(os.path.join(msg_root, "Multi", "MSG*.db")) + glob.glob(os.path.join(msg_root, "MSG*.db")):
        inv.message.append(f)
        try:
            latest = max(latest, os.path.getmtime(f))
        except OSError:
            pass
    for f in glob.glob(os.path.join(msg_root, "MicroMsg.db")) + glob.glob(os.path.join(msg_root, "*Contact*.db")):
        inv.contact.append(f)
    for f in glob.glob(os.path.join(msg_root, "*Session*.db")) + glob.glob(os.path.join(msg_root, "Multi", "*Session*.db")):
        inv.session.append(f)
    if not inv.message:
        return None
    return Account(profile_dir=profile, version="v3", inventory=inv, latest_db_mtime=latest)


def find_accounts(root: str) -> list[Account]:
    """在一个数据根目录下找出所有账号 profile（靠「目录里是否真有库」判断，跳过 all_users/Backup 等非账号目录）。"""
    accounts: list[Account] = []
    try:
        entries = [os.path.join(root, d) for d in os.listdir(root)]
    except OSError:
        return accounts
    for p in entries:
        if not os.path.isdir(p):
            continue
        acc = _scan_v4_account(p) or _scan_v3_account(p)
        if acc:
            accounts.append(acc)
    return accounts


# ── 总编排 ───────────────────────────────────────────────────────────────────
def locate() -> LocateResult:
    res = LocateResult(status="ok", platform=sys.platform)

    denied: list[str] = []
    if chat_text_supported():
        res.running_clients = running_clients()
        res.data_roots = candidate_roots()
    else:
        res.data_roots, denied = _posix_roots()

    if not res.data_roots and denied:
        res.status = "no_permission"
        res.messages.append("找到了微信的数据位置，但系统不让读：%s。%s" % (denied[0], platforminfo.privacy_hint()))
        return res
    if not res.data_roots:
        res.status = "no_data_dir"
        res.messages.append("没找到微信的数据目录。可能是没装、或把数据存到了我没探到的位置——请告诉我聊天数据所在的文件夹。")
        return res

    all_accounts: list[Account] = []
    for r in res.data_roots:
        all_accounts.extend(find_accounts(r))
    # 同一 profile 可能经由多个候选根重复命中，按路径去重
    uniq: dict[str, Account] = {}
    for a in all_accounts:
        uniq.setdefault(os.path.normpath(a.profile_dir).lower(), a)
    res.accounts = list(uniq.values())

    if not res.accounts:
        res.status = "unknown_layout"
        res.messages.append(
            "找到了微信数据目录，但里面没认出熟悉的库结构（可能是新版微信改了存储方式）。我需要看一下目录结构再适配，不会乱猜。"
        )
        return res

    # 挑「最近在用」的账号作主账号：库文件最新修改时间最大者
    res.accounts.sort(key=lambda a: a.latest_db_mtime, reverse=True)
    res.primary = res.accounts[0]

    if not chat_text_supported():
        res.messages.append(CHAT_TEXT_UNSUPPORTED % platforminfo.os_name())
    elif not res.running_clients:
        res.messages.append("微信当前没在运行/没登录——能定位到数据，但取不到解密密钥。整理前请先打开并登录微信。")

    return res


def _fmt_ts(ts: float) -> str:
    import datetime as _dt
    if not ts:
        return "—"
    return _dt.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def _human(res: LocateResult) -> str:
    lines = []
    lines.append(f"状态: {res.status}   系统: {res.platform}")
    lines.append(f"运行中的微信客户端: {len(res.running_clients)} 个")
    for c in res.running_clients:
        lines.append(f"   - {c['name']} (pid={c['pid']}, {c['version']})  {c.get('exe','')}")
    lines.append(f"数据根目录候选: {len(res.data_roots)} 个")
    for r in res.data_roots:
        lines.append(f"   - {r}")
    lines.append(f"识别到账号: {len(res.accounts)} 个")
    for a in res.accounts:
        inv = a.inventory
        star = "★主" if a is res.primary else "  "
        lines.append(
            f"   {star} [{a.version}] {a.profile_dir}"
        )
        lines.append(
            f"        消息库 {len(inv.message)} 个 / 联系人库 {len(inv.contact)} / 会话库 {len(inv.session)} / 其它 {len(inv.others)}；最近修改 {_fmt_ts(a.latest_db_mtime)}"
        )
        for f in inv.message:
            try:
                sz = os.path.getsize(f) / (1024 * 1024)
            except OSError:
                sz = 0
            lines.append(f"           · {os.path.basename(f)}  {sz:.1f} MB")
    if res.messages:
        lines.append("提示:")
        for m in res.messages:
            lines.append(f"   ! {m}")
    return "\n".join(lines)


if __name__ == "__main__":
    r = locate()
    print(_human(r))
    if "--json" in sys.argv:
        # 只输出结构（不含库内容），便于上层程序消费
        def _slim(res: LocateResult) -> dict:
            d = res.to_dict()
            return d
        print("\n=== JSON ===")
        print(json.dumps(_slim(r), ensure_ascii=False, indent=2, default=str))
