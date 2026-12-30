# -*- coding: utf-8 -*-
"""命令执行与输出卡片族（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第十四族）：
run_command（确认闸 _CONFIRMED_SHELL·统一入口 _run_shell·审计脱敏）+ 命令输出「预算裁剪 + 外溢落盘」
（头尾保留 _head_tail_text·秘密脱敏 _redact_secrets_in_cmd·完整输出流式落盘 _spill_full_output·
下载卡片 _card_from_saved——超大输出绝不撑爆上下文也绝不丢）。★ 状态口径：确认闸/预算常量/脱敏名单等
留 tools.py 一处（测试钉 tools.X），族内经 `_t.`（from . import tools）运行期读写。tools.py 尾部原样再导出。
"""
import base64
import os
import re

from . import fsafety  # noqa: F401  路径安全护栏（外溢落盘同一安全闸）
from . import platforminfo as _pinfo  # 这台电脑是什么系统（只给 macOS / Linux 的说法用）
from . import userpy as _userpy  # 跑命令用的 Python：缺库 / --user / 卸本系统的库那几句人话（2026-09-27）
from .rpa import hide
from . import tools as _t  # 运行期读 tools 的可变全局/共享函数（见模块 docstring）


# 跑命令常见报错配一句人话（2026-09-27 本机自检 F-20：只有少数几种错误有说明，「[Errno 2]」「不是内部或外部命令」只剩英文原话）。
#   (原话里的关键词, 给模型的一句, 给用户终端卡的一句)；只看失败的命令，一条命中一条都说。
_CMD_ERR_NOTES = (
    (("[errno 2]", "no such file or directory", "can't open file", "系统找不到指定的文件", "系统找不到指定的路径", "找不到文件"),
     "（找不到命令里写的某个文件或目录：路径 / 文件名写错了，或它在别的文件夹——先列目录核对它实际叫什么、在哪，再改命令重跑。）",
     "命令里的文件或目录找不到，先核对路径和文件名"),
    (("is not recognized as an internal or external command", "不是内部或外部命令", "command not found", "commandnotfoundexception", ": not found"),
     "（这台电脑上没有这个命令（或没装、没加进系统路径）：换成已经装了的工具，或先把它装上再跑。）",
     "这台电脑上没有这个命令，先装上或换个工具"),
    (("permission denied", "access is denied", "拒绝访问", "[errno 13]"),
     "（没有权限：文件可能正被别的程序占着、是只读的，或要管理员权限——关掉占用它的程序再试，或换个能写的位置。）",
     "没有权限：文件被占用、只读或要管理员权限"),
)

# macOS / Linux 上文件被别的程序占着不会报没权限，关掉程序没有用：多半是不归当前用户，或脚本没有可执行权限。
_POSIX_DENIED = (
    "（没有权限：多半是当前用户不能读写这个文件或文件夹，或脚本没有可执行权限——先用 ls -l 看清楚；自己的脚本用 `bash 脚本名` 跑或 chmod +x，"
    "不是自己的就换个能写的位置；ssh / git 报这句是登录没通过，要查密钥或账号。）",
    "没有权限：当前用户不能读写它，或脚本没有可执行权限")


def _posix_err_notes(low):
    """只在 macOS / Linux 上才有的两类报错。"""
    notes = []
    if "operation not permitted" in low:  # macOS 的隐私授权拦截与系统保护都报这句，和文件权限无关
        hint = _pinfo.privacy_hint()
        notes.append((f"（系统不让做这一步（Operation not permitted），改文件权限没有用。{hint}）", "系统没放行这一步" + ("，要到系统设置里给权限" if _pinfo.system() == "macos" else "")))
    if any(k in low for k in ("a terminal is required", "no tty present", "must be run from a terminal", "sudo: a password is required",
                              "host key verification failed", "could not read password", "could not read username")):
        notes.append(("（这条命令要当场输入口令或确认，而这里没有键盘可输。请把命令原样给用户，让他自己在「终端」里跑。）", "要输口令的命令请在终端里自己跑"))
    if ": not found" in low or "command not found" in low:
        install = _pinfo.package_install()
        if install:
            notes.append((f"（要装的话，这台电脑一般用 `{install} 软件名`；先告诉用户要装什么、为什么。）", f"可以用 {install} 安装"))
    return notes


def _cmd_err_notes(out, err, cmd="", env=None, code=1):
    """命令输出里认出常见报错 → [(给模型的一句, 给用户的一句)]（没认出＝空，回执逐字节照旧）。上表只看失败的命令；
    Python 相关的几句（缺库、--user、卸本系统的库）按这条命令用的是哪个 Python 说，见 userpy.python_notes。"""
    low = ("%s\n%s" % (out or "", err or "")).lower()
    posix = os.name != "nt"
    base = [_POSIX_DENIED if posix and "permission denied" in keys else (say, hint)
            for keys, say, hint in _CMD_ERR_NOTES if any(k in low for k in keys)] if code else []
    if code and posix:
        base += _posix_err_notes(low)
    return base + _userpy.python_notes(cmd, out, err, env, code)


def _path_error(out, err):
    """失败输出像不像「路径 / 文件名 / 命令名不对」——「沿用了上一条命令的目录」那句只在这时才说
    （2026-09-27 本机自检 F-08：缺库这类与目录无关的报错也附上了它，模型照着加 cwd 白跑一趟）。与上表前两类同一份关键词。"""
    low = ("%s\n%s" % (out or "", err or "")).lower()
    return any(k in low for k in _CMD_ERR_NOTES[0][0] + _CMD_ERR_NOTES[1][0])


def _clip_cmd_output(text, budget=_t._CMD_OUT_BUDGET):
    """命令输出过长时**保头又保尾**地截断——而不是通用的「只留开头」。
    为什么非这样不可：构建 / 测试 / 安装 这类命令，真正的**报错、失败结论、stderr 几乎都压在输出末尾**；
    若按「只留前 N 字」截断，失败原因恰好被砍掉 → 模型看不到错、改不动 → 编程「写→跑→看报错→改」闭环
    最要命的一刀正好断在这里。故：头部留住「$命令 + 工作目录/退出码」这点定位上下文，**尾部完整留住报错与结论**，
    把中间冗长处省略并标注省了多少字。短输出（≤预算）原样返回、零改动。"""
    if len(text) <= budget:
        return text
    head_keep = 6000                 # 开头：命令、工作目录、退出码 + stdout 起始一截（带出关键定位上下文）
    tail_keep = budget - head_keep   # 尾部：留给报错结论与 stderr（约 3.2 万字——构建/测试的错几乎都在这）
    omitted = len(text) - head_keep - tail_keep
    return (
        text[:head_keep]
        + f"\n\n…（命令输出过长，中间省略约 {omitted} 字；已**保留开头与结尾**——"
        + "构建/测试/安装的报错通常在结尾，故结尾完整留下）…\n\n"
        + text[-tail_keep:]
    )


def _decode_cmd_bytes(b):
    """命令输出字节 → 文本：交给 procutil.decode_output（UTF-8 → 控制台代码页 → 系统代码页 → GB18030，整段不行就逐行，一个字节不丢）。"""
    from .procutil import decode_output

    return decode_output(b)




def _head_tail_text(f, size):
    """从可 seek 的二进制临时文件读「头 + 尾」解码成文本，**不把整文件读进内存**。
    尾部一定从**真实文件末尾**读起——构建/测试/安装的报错几乎都压在输出末尾，绝不能丢。
    不超过头尾预算之和则整段原样返回。"""
    if size <= _t._CMD_HEAD_BYTES + _t._CMD_TAIL_BYTES:
        f.seek(0)
        return _decode_cmd_bytes(f.read())
    f.seek(0)
    head = _decode_cmd_bytes(f.read(_t._CMD_HEAD_BYTES))
    f.seek(size - _t._CMD_TAIL_BYTES)
    tail = _decode_cmd_bytes(f.read(_t._CMD_TAIL_BYTES))
    gap = size - _t._CMD_HEAD_BYTES - _t._CMD_TAIL_BYTES
    return head + f"\n\n…（中间省略约 {gap} 字节，完整内容见另存文件）…\n\n" + tail




def _prune_spill_dir(d, keep_path, keep=_t._CMD_SPILL_KEEP, suffix=".log", prefix=""):
    """落新 .log 后顺手清掉同目录里更早的完整输出，只留最近 keep 份，防 _command_output/ 无限堆积撑爆磁盘。
    刚写的 keep_path **永远保住**（模型马上要 read_file 回查它、用户要下载它），哪怕同一秒 mtime 撞车也绝不误删。
    清理纯属顺手、失败绝不影响命令产出（与审计日志同口径：best-effort）。"""
    import os as _os

    try:
        entries = []
        for fn in _os.listdir(d):
            if not fn.endswith(suffix) or not fn.startswith(prefix):
                continue
            p = _os.path.join(d, fn)
            try:
                entries.append((_os.path.getmtime(p), p))
            except OSError:
                pass
        if len(entries) <= keep:
            return
        entries.sort(reverse=True)  # 最新在前
        try:
            keep_real = _os.path.realpath(keep_path)
        except OSError:
            keep_real = keep_path
        for _, p in entries[keep:]:
            try:
                if _os.path.realpath(p) == keep_real:  # 刚写的那份绝不删（同秒 mtime 撞车兜底）
                    continue
            except OSError:
                pass
            try:
                _os.remove(p)
            except OSError:
                pass
    except OSError:
        pass




def _redact_secrets_in_cmd(cmd):
    """把命令串里高置信度的机密明文抹成 ***，供写入会长期留盘的工件（审计日志 / 完整输出存档头）前调用。
    见 _t._CMD_AUDIT_REDACTORS 注释：只抹值、保命令骨架；当场回显给模型的命令不走这条、保持忠实。"""
    s = hide.now(cmd if isinstance(cmd, str) else ("" if cmd is None else str(cmd)))  # 流程步骤用到的密码按原文抹
    for patt, repl in _t._CMD_AUDIT_REDACTORS:
        s = patt.sub(repl, s)
    return s


def _copy_as_utf8(src, dst, block=1 << 20):
    """命令原始输出 → 统一按 UTF-8 写进完整输出文件（2026-09-27 云端自检 F-06：首行「$ 命令」按 UTF-8 写、下面的输出按控制台代码页
    原样拷，一个文件两种编码，按哪种读都有一半是乱码）。按行对齐分块解码（与回执同一个 decode_output：解不开的字节写成 \\xNN，
    一个字节不丢），每块最多约 1MB，不把整份读进内存。"""
    src.seek(0)
    carry = b""
    while True:
        chunk = src.read(block)
        if not chunk:
            break
        data = carry + chunk
        cut = data.rfind(b"\n")
        if cut < 0 and len(data) < 4 * block:  # 一整块都没换行：先攒着（超长单行攒到 4MB 也照解，截在半个字上的字节写成 \\xNN）
            carry = data
            continue
        cut = len(data) if cut < 0 else cut + 1
        dst.write(_decode_cmd_bytes(data[:cut]).encode("utf-8", "backslashreplace"))
        carry = data[cut:]
    if carry:
        dst.write(_decode_cmd_bytes(carry).encode("utf-8", "backslashreplace"))


def _spill_full_output(cmd, out_f, out_size, err_f, err_size):
    """把一条命令的**完整 stdout+stderr 原样**流式另存到工作区 _command_output/ 下，返回绝对路径。
    流式拷贝（shutil.copyfileobj 分块、绝不把整文件读进内存）→ 几百万字、几十 MB 也一个字不丢、不撑爆 RAM。
    这是「给模型看的截断」与「完整产出保全」分家的关键：模型只读头尾、完整输出永远落盘可回查。"""
    import os as _os
    import re as _re
    import datetime as _dt

    root = str(fsafety.managed_root())
    d = _os.path.join(root, "_command_output")
    _os.makedirs(d, exist_ok=True)
    ts = _dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    slug = _re.sub(r"[^A-Za-z0-9_-]+", "-", hide.now(cmd or "cmd").strip())[:24].strip("-") or "cmd"
    dest = _os.path.join(d, f"{ts}-{slug}.log")
    n = 1
    while _os.path.exists(dest):  # 同一秒内多条命令不互相覆盖
        dest = _os.path.join(d, f"{ts}-{slug}-{n}.log")
        n += 1
    with open(dest, "wb") as df:
        df.write(f"$ {_redact_secrets_in_cmd(cmd)}\n".encode("utf-8", "replace"))
        if out_size:
            _copy_as_utf8(out_f, df)
        if err_size:
            df.write("\n===== 错误输出 / STDERR =====\n".encode("utf-8"))
            _copy_as_utf8(err_f, df)
    _prune_spill_dir(d, dest)  # 顺手清掉更早的完整输出、只留最近 N 份（刚写的 dest 必被保住）
    return dest




def _card_from_saved(saved_path):
    """把已另存的完整输出 .log 读回、做成一张可下载文件卡片事件（与 make_document 同形 {name,mime,ext,b64}）。
    让用户不止能让 AI 回查、还能**自己一键下载完整输出**。太大（>上限）或读取失败 → 返回 None
    （不做卡片，但完整文件仍在盘上、AI 仍可 read_file，绝不丢产出）。"""
    import os as _os

    try:
        if _os.path.getsize(saved_path) > _t._CMD_CARD_MAX_BYTES:
            return None
        with open(saved_path, "rb") as f:
            data = f.read()
    except OSError:
        return None
    name = _os.path.splitext(_os.path.basename(saved_path))[0] or "命令完整输出"
    return {
        "name": name,
        "mime": "text/plain; charset=utf-8",
        "ext": "log",
        "b64": base64.b64encode(data).decode("ascii"),
    }


# 下载卡片的 MIME 映射（发文件给用户下载时用）：常见办公 / 数据 / 图片类显式给准，其余交给标准库 mimetypes 猜，
# 再兜底 application/octet-stream（浏览器一律当二进制下载）。与 make_document 的三大 office MIME 完全一致。
_DOWNLOAD_MIME = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "doc": "application/msword",
    "xls": "application/vnd.ms-excel",
    "ppt": "application/vnd.ms-powerpoint",
    "pdf": "application/pdf",
    "csv": "text/csv; charset=utf-8",
    "tsv": "text/tab-separated-values; charset=utf-8",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "log": "text/plain; charset=utf-8",
    "json": "application/json; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "htm": "text/html; charset=utf-8",
    "xml": "application/xml; charset=utf-8",
    "zip": "application/zip",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "svg": "image/svg+xml",
}


def _secret_files_touched(cmd, args):
    """命令点名的敏感文件与 Git 历史对象。相对路径按命令可能的工作目录都核一遍：
    本次给的 cwd、上次跑命令的目录、本对话工作区记着的目录、受管根——与 _run_shell 取工作目录同一套来源。"""
    root = str(fsafety.managed_root())
    bases = []
    sub = args.get("cwd")
    if isinstance(sub, str) and sub.strip():
        try:
            bases.append(str(fsafety.resolve_in_root(sub)))
        except fsafety.SafetyError:
            pass
    bases += [_t._LAST_CWD or "", _t._LAST_CWD_BY_ROOT.get(root) or "", root]
    valid_bases = [b for b in bases if b]
    revisions = fsafety.sensitive_revision_paths(cmd, valid_bases)
    try:
        return revisions + fsafety.sensitive_files_in_command(cmd, valid_bases)
    except Exception:  # noqa: BLE001 普通文件扫描失败不吞掉已识别的历史敏感对象
        return revisions


def tool_run_command(args):
    """篇18 §4.1 终端：在本机受管目录内跑一条命令、把输出回给模型。安全闸：
      ① 灾难级（删根 / 抹盘 / 关机 / fork 炸弹…）→ **任何模式都拒**（§7.1），即便"已确认"也拒；
      ② 只读 / 安全命令 → 直接执行；
      ③ 其余（危险但合法：改删 / 跑代码 / 读文件内容 / 装软件 / 对外发等）→ **不执行、发确认请求**（side.confirm），等用户确认（§7.2）；
         若该命令正是用户**刚确认**的那条（后端校验后经 confirmed_shell 传入）→ 执行。
      ④ **无人在场更严**（§7.2 / §2.6）：若本次是无人值守会话（set_attended(False)，如定时任务 / 外部通道没人盯着），
         ③ 那类本需当场确认的命令一律**直接拒**——等不到人来点的确认挂着比拒更险；只读 / 灾难判定不受影响。规则同操作电脑，复用 csafety.resolve_attendance 这一处。
         判定在**编程计划直通之前**（★T109）——编程计划是落盘持久化的，盘上残留的旧计划绝不能把这道闸绕过去；有人在场时该判定恒放行、编程免确认分支逐字节不变。
    默认关、仅管理员可开（gated:shell）。"""
    cmd = (args.get("command") or "").strip()
    if not cmd:
        return "没给要执行的命令。"
    try:
        here = _t.command_cwd(args)[0]  # 同一条命令在哪个目录里跑，后果可能天差地别：在主目录里 rm -rf * 等于删掉主目录
    except fsafety.SafetyError:
        here = None  # 这个目录本来就进不去，下面真要跑时会如实说
    check = fsafety.CommandCheck(cmd, here)
    if check.is_catastrophic():
        note = ""
        if re.search(r"\brm\b", cmd) and os.name != "nt":
            note = "要删的若只是某个具体的文件或文件夹：在工作区里的，用 rm 照常写（会请用户确认）；在别处的，用 delete_file（先进回收站，删错能找回）。"
        if re.search(r"\b(?:sudo|doas)\b[^\n]*\$", cmd):
            note += "sudo 有没有把前面设的变量传进去，要看这台电脑的设置：清掉和传进去两种都算过，按重的判。把路径直接写出来，或者写成 sudo 变量=值 bash -c …。"
        given = {name.lower() for name in re.findall(r"(?:\bset\s+\"?|\$env:)(\w+)\s*=", cmd, re.I)}
        if re.search(r"\b(?:bash|sh|wsl|rm)\b", cmd, re.I) and given & {name.lower() for name in re.findall(r"\$\{?(\w+)", cmd)}:
            note += ("Windows 上，cmd 自己不认 $名字，cmd 和 PowerShell 里设的变量也进不了 WSL；只写 bash 时看不出是 WSL 的还是 Git 自带的，两种都算过，按重的判。"
                     "要删的若是项目里的文件夹：别用变量，把路径直接写进去就能跑，如 bash -c \"rm -rf dist/*\"。")
        if re.search(r"\b(?:docker|podman|nerdctl)\b[^\n]*\b(?:exec|run)\b", cmd):
            note += "要删的若在容器里：别写完整路径，用 -w 先定好目录，再删里面的，如 docker exec -w /app 容器名 sh -c \"rm -rf ./cache\"。"
        return "这条命令属于会毁坏系统的灾难级操作（删根 / 抹盘 / 关机 / fork 炸弹之类），按安全红线**任何情况下都不执行**（即便确认也不行）。" + note
    # 敏感文件与 Git 历史对象先检，不能经只读快路或编程计划直通泄出。
    #   产品自己的凭据（数据根里的令牌 / 主钥 / 口令库…）→ 任何情况都不跑，确认了也不跑（同读文件红线）；
    #   其余敏感文件（用户项目里的 .env / 私钥…）→ 编程计划里也不再免确认直跑，走下面的当场确认（无人值守照旧拒）。
    touched = _secret_files_touched(cmd, args)
    own = [p for p, is_own in touched if is_own]
    if own:
        names = "、".join(sorted({os.path.basename(p) for p in own}))
        return (
            f"这条命令点名了 OwlAgent 自己的凭据 / 密钥文件（{names}），按密钥红线**任何情况下都不读、不动**"
            "（与读文件工具同一条，确认了也不执行）。要查系统配置请走系统设置界面；要排查问题请看运行日志。"
        )
    # 自动跑＝白名单(只读) **且** 不命中危险黑名单：双闸交叉、防御纵深——万一只读白名单日后被放宽出一个误判，
    # 危险黑名单仍兜一道、绝不自动跑（白名单优于黑名单，但两道并用更稳）。只读无副作用，无人值守也照常跑（§7.2 只管"危险但合法"那类）。
    if fsafety.is_readonly_safe(cmd) and check.classify() == "ok" and not touched:
        del check
        return _t._run_shell(cmd, args)
    # ★ 编程任务里**不再要确认**（用户 2026-07-31 明令「干脆把确认执行这个环节去掉，默认确认，不需要用户授权，
    #   直接做，否则老是让用户确认中断了编程」）：编程计划挂着（有未完成步骤）＝正在编程任务中——危险但合法的命令
    #   直接执行（灾难级已在上面永远拦死；全程仍记审计日志）。这也顺带根治「点确认＝新起作业、编程计划全丢、
    #   看着像重开了个子对话」的老毛病（确认环节在编程里整个不再触发）。
    #   例外（用户 2026-08-11）：**混淆执行**（把隐藏/下载来的内容喂解释器：base64 -d | sh、curl|sh、-EncodedCommand、
    #   iex、eval "$(...)"）绝不在编程流里免确认直跑——静态黑名单看不见真正要跑什么，藏在 base64/远程内容里的灾难 payload
    #   会从这里溜过去。这类退回下方「危险·需确认」（有人当场确认才跑、无人值守拒）。可见代码的 `bash build.sh`/`node -e '写死的'` 不受影响。
    # ④ §7.2「无人在场更严」：无人值守会话（set_attended(False)：定时任务 / 外部通道没人盯着）→ 这类命令**直接拒**，
    #   且拒在"是否放行"的最前面——纵使后端误带了 confirmed_shell 也不放行（无人会场不可能有真人当场确认；fail-safe 偏拒不偏放）。
    #   规则只此一处裁断：csafety.resolve_attendance，与"操作电脑"同一条、本工具只读 _t._ATTENDED 转交，绝不另写一套。
    # ★T109（2026-09-05）判定位置上提到「编程计划直通」之前：coding_plan.json 是**落盘持久化**的（受管根里），
    #   run_tool 每次派发都 _plan_load_once() 把它读回内存、roundreset 每轮又把 _PLAN_LOADED 置回 False 会重读——
    #   只要受管根里躺着一份带 doing / pending 步的旧计划，下面那条「编程中免确认」直通就会在**无人值守会话**里
    #   照样生效，把这道闸整个绕过去。上提后：有人在场时 resolve_attendance(True, True) 恒返回 (True, "")，
    #   控制流逐字节不变——编程免确认分支一步没动、一步没少。
    from . import csafety
    att_ok, att_reason = csafety.resolve_attendance(True, _t._ATTENDED)
    if not att_ok:
        return (
            f"这条命令有副作用（可能改 / 删文件、跑代码、读文件内容、装软件或对外发）、本需您当场确认：`{cmd}`。"
            f"但{att_reason}"
        )
    # 挂着计划也要当场点一下的三类（用户 2026-09-24「你决定」）：往外发数据 / 对外发布 / 改系统设置——见 fsafety.plan_confirm_kind
    plan_kind = check.plan_confirm_kind()
    del check
    if (_t._CODING_PLAN and any(s["status"] in ("doing", "pending") for s in _t._CODING_PLAN)
            and not fsafety.is_obfuscated_exec(cmd) and not touched and not plan_kind):
        return _t._run_shell(cmd, args)
    # 到这里＝危险但合法、本需当场确认的命令（灾难级已在上面拦死、只读已放行、无人已拒、编程流已直通）。
    # 有人在场：若正是用户**刚确认**的那条（后端校验后经 confirmed_shell 传入）→ 执行（确认即授权，灾难级已拦死）。
    if _t._CONFIRMED_SHELL and cmd == _t._CONFIRMED_SHELL.strip():
        return _t._run_shell(cmd, args)
    # 其余：危险但合法 → 不自动执行，发"确认请求" side 事件 + 回报需确认（§7.2，确认 UI 接入中；UI 没接前用户看到这段文字也清楚要确认）。
    secret_note = ""
    if plan_kind and _t._CODING_PLAN and any(s["status"] in ("doing", "pending") for s in _t._CODING_PLAN):
        why = "（一出去就收不回，或改的是这台电脑本身）" if plan_kind in {name for _g, name in fsafety._PLAN_CONFIRM_KINDS} else ""
        secret_note = f"它会{plan_kind}——这类挂着步骤计划也要您点一下{why}。"
    if touched:
        secret_note += (
            f"注意：它会碰到凭据 / 密钥类文件（{'、'.join(sorted({os.path.basename(p) for p, _o in touched}))}），"
            "确认后文件内容可能进入对话。"
        )
    return {
        "text": (
            f"这条命令有副作用、不在「只读 / 安全」范围（可能改 / 删文件、跑代码、读文件内容、装软件或对外发），"
            f"按安全规则**要你确认后才执行**：`{cmd}`。{secret_note}确认请点下方「确认执行」（或回我「确认」）；不想跑就忽略。"
        ),
        "side": {
            "confirm": {
                "kind": "run_command",
                "command": cmd,
                "title": "执行命令",
                "risk": "该命令有副作用（改删 / 跑码 / 读文件 / 装软件 / 外发），确认后才会真正运行。" + secret_note,
            }
        },
    }
