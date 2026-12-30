"""
微信接入层·总编排：自动定位 → 取密钥 → 解密 → 提取 → 统一消息。

全程零硬编码路径（目录由 wechat_locate 动态发现）。解密产物只写进临时工作目录，
提取完即删（用完即弃，明文不留盘）。本文件只负责「拿到统一消息」，清洗/去重/分组/出文档
由共用整理引擎接手。

用法：
    python -m chatlog_organizer.run_wechat --probe     # 只解密+提取+报数（不出文档、不留明文）
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field

from owlagent_engine import platforminfo

from . import wechat_locate
from .wechat_decrypt import acquire_keys, decrypt_files_with_keys
from .wechat_extract import build_contact_map, extract_messages
from .organize import organize
from .chatlog_doc import build_archive, verify_archive
from .experience import build_handbook
from .wechat_materials import harvest_from_wechat, extract_to_markdown, _human_size
from .models import Message, safe_localtime


# 取钥等待窗口：给用户留出在微信里点开一个聊天、触发库访问的时间（密钥才会驻留内存）。
KEY_WAIT_SECONDS = 90.0

# 拉起微信用的进程标志：DETACHED_PROCESS|CREATE_NEW_PROCESS_GROUP——让新微信脱离本进程独立活，
# 引擎子进程退出也不连累它；CREATE_NO_WINDOW——taskkill 不闪黑窗。
_DETACHED = 0x00000008 | 0x00000200
_NO_WINDOW = 0x08000000


def _restart_wechat(on_status=None) -> bool:
    """一键「重启微信再抓钥」：先记下在跑的微信 exe 路径，杀掉，再原路拉起。
    返回 True＝确实重启了；False＝没有可重启的微信（没在跑 / 拿不到 exe 路径）——上层照常走取钥/报错。

    为什么重启最稳：解密密钥只有在微信『刚访问过本地库』时才驻留内存，空闲久了连接释放、密钥就没了；
    重启后登录会重新打开所有库，密钥必然重新进内存——比干等用户去点开某个聊天更可靠。
    破坏性动作（杀进程）只集中在此处；只读的 wechat_locate 绝不碰杀/起。
    铁律：必须在「杀之前」抓到 exe 路径，否则杀完就无从复活、把用户置于更糟境地（微信被关、还登不回来）。
    """
    from .wechat_locate import running_clients
    # 只重启「拿得到 exe 路径」的微信——拿不到就无法复活，宁可不动它。
    live = [c for c in running_clients() if c.get("exe")]
    if not live:
        return False
    exes: list[str] = []
    seen: set[str] = set()
    for c in live:
        ex = c["exe"]
        if ex.lower() not in seen:
            seen.add(ex.lower())
            exes.append(ex)
    if not exes:
        return False
    if on_status:
        on_status(-2, 0.0)  # -2＝正在重启微信（上层据此出「正在重启微信…」文案）
    # 1) 杀掉所有微信进程（连子进程一并 /T）。best-effort：杀不动也继续，下面拉起会让微信归一实例。
    for c in live:
        try:
            subprocess.run(["taskkill", "/PID", str(c["pid"]), "/T", "/F"],
                           capture_output=True, timeout=15, creationflags=_NO_WINDOW)
        except Exception:
            pass
    time.sleep(2.0)
    # 2) 原路拉起（每个唯一 exe 一次）。
    for ex in exes:
        try:
            subprocess.Popen([ex], cwd=os.path.dirname(ex) or None,
                             creationflags=_DETACHED, close_fds=True)
        except Exception:
            pass
    # 3) 等微信重新出现（最多 ~30s），再宽限几秒让它登录、把消息库都打开、密钥进内存。
    deadline = time.time() + 30.0
    while time.time() < deadline:
        time.sleep(2.0)
        if running_clients():
            time.sleep(3.0)
            return True
    return True  # 即便没探到也算「已重启」：随后取钥的等待窗口会继续等它起来。


@dataclass
class ExtractStats:
    account_dir: str
    version: str
    contacts: int
    message_dbs_decrypted: int
    message_dbs_total: int
    messages: int
    keep_dir: str | None = None
    archived_ok: bool | None = None
    archived_expected: int = 0
    archived_readback: int = 0
    warnings: list[str] = field(default_factory=list)


def gather_messages(keep_decrypted: bool = False, wait_seconds: float = KEY_WAIT_SECONDS,
                    on_status=None, restart_client: bool = False) -> tuple[list[Message], ExtractStats]:
    """定位→解密→提取，返回统一消息列表与统计。失败抛 RuntimeError（含友好原因）。

    wait_seconds：取钥等待窗口。密钥只有在微信『有打开着的库连接』时才驻留内存，所以若一时取不到，
    会在这个窗口内反复尝试，等用户在微信里点开任意聊天触发一次库访问。
    restart_client=True：取钥前先「重启一次微信」（杀掉再原路拉起）——这是让密钥重回内存最稳的触发方式，
    供「一键重启再抓」用。库文件路径不随重启变，故重启后沿用本次盘点的库清单即可；进程号会变，由 _live_pids 跟上。
    """
    if not wechat_locate.chat_text_supported():
        raise RuntimeError(wechat_locate.CHAT_TEXT_UNSUPPORTED % platforminfo.os_name())
    loc = wechat_locate.locate()
    if loc.status != "ok" or not loc.primary:
        reason = "；".join(loc.messages) or f"定位失败（{loc.status}）"
        raise RuntimeError(reason)
    if not loc.running_clients:
        raise RuntimeError("微信没在运行或未登录，取不到解密密钥。请先打开并登录微信再试。")
    if loc.primary.version != "v4":
        raise RuntimeError(f"当前账号是 {loc.primary.version} 结构，本接入层目前只适配微信 4.x（v4）。")

    acc = loc.primary
    inv = acc.inventory
    to_decrypt = list(inv.message) + list(inv.contact) + list(inv.session)

    def _live_pids() -> list[int]:
        # 每轮重新发现微信进程：用户重启微信后进程号会变，这样窗口内能跟上新进程抓钥。
        live = wechat_locate.locate()
        return [c["pid"] for c in live.running_clients] if live.running_clients else []

    if restart_client:
        # 杀微信再原路拉起；老进程号随之作废，下面用 _live_pids 重新发现新进程来抓钥。
        _restart_wechat(on_status=on_status)

    pids = _live_pids() or [c["pid"] for c in loc.running_clients]
    keys = acquire_keys(pids, list(inv.message), wait_seconds=wait_seconds,
                        on_status=on_status, pid_provider=_live_pids)
    if not keys:
        from .export import WECHAT_KEY_HINT  # 取不到钥匙时的出路只写一处（对话工具回执与这里的报错共用）
        raise RuntimeError("暂时取不到聊天库的解密钥匙，这次读不到聊天正文。" + WECHAT_KEY_HINT)

    work = tempfile.mkdtemp(prefix="wxorg_")
    try:
        decrypted = decrypt_files_with_keys(to_decrypt, keys, work)
        msg_dbs = [decrypted[s] for s in inv.message if s in decrypted]
        contact_db = next((decrypted[s] for s in inv.contact if s in decrypted), None)
        session_db = next((decrypted[s] for s in inv.session if s in decrypted), None)
        if not msg_dbs:
            raise RuntimeError("消息库一个都没解开——密钥与库未配上，请确认是同一登录账号。")

        warns: list[str] = []
        contact_map = build_contact_map(contact_db, session_db, on_warn=warns.append)
        # 把「我」补进映射：profile 名形如 wxid_xxx_yyy，去掉末段后缀即本人 wxid
        base = os.path.basename(acc.profile_dir.rstrip("\\/"))
        my_wxid = "_".join(base.split("_")[:-1]) if "_" in base else base
        if my_wxid:
            contact_map.setdefault(my_wxid, "我")

        messages = extract_messages(msg_dbs, contact_map, on_warn=warns.append)
        stats = ExtractStats(
            account_dir=acc.profile_dir,
            version=acc.version,
            contacts=len(contact_map),
            message_dbs_decrypted=len(msg_dbs),
            message_dbs_total=len(inv.message),
            messages=len(messages),
            keep_dir=work if keep_decrypted else None,
            warnings=warns,
        )
        return messages, stats
    finally:
        if not keep_decrypted:
            shutil.rmtree(work, ignore_errors=True)  # 用完即弃：删掉解密出的明文库


def export_archive(out_dir: str, wait_seconds: float = KEY_WAIT_SECONDS,
                   on_status=None, base_title: str = "微信聊天原始档案",
                   with_handbook: bool = True) -> tuple[list[str], ExtractStats]:
    """全自动出文档：定位→解密→提取→整理→出 Word 原始档案（分册 + 总目录），写入 out_dir。

    with_handbook=True 时再出一本「工作经验手册」（按 8 大业务主题归类、手机号脱敏）。
    返回（写出的文件路径列表, 提取统计）。解密明文用完即弃，不落盘；落盘的只有 Word 成品。
    """
    messages, stats = gather_messages(keep_decrypted=False, wait_seconds=wait_seconds, on_status=on_status)
    convs, _org = organize(messages)
    files = build_archive(convs, base_title=base_title)
    # 反向读回对账：把刚生成的各册再读一遍，确认落盘条数与整理后条数一致（出档无丢条）。
    ok, expected, got = verify_archive(files, convs)
    stats.archived_ok = ok
    stats.archived_expected = expected
    stats.archived_readback = got
    if with_handbook:
        files.append(("微信聊天记录整理成工作经验.docx", build_handbook(messages)))
    os.makedirs(out_dir, exist_ok=True)
    written: list[str] = []
    for name, data in files:
        path = os.path.join(out_dir, name)
        with open(path, "wb") as f:
            f.write(data)
        written.append(path)
    return written, stats


def export_materials(dest_root: str, with_md: bool = True, on_event=None):
    """不靠密钥的「微信资料整理」：把硬盘上的明文附件（图片/Word/PDF/PPT/Excel/音视频…）分类归集到
    <dest_root>/微信资料整理/，再把文档类抽成 markdown。返回（归集统计, 提取统计或 None）。

    与 export_archive 互补：那条要解密密钥出聊天正文；这条**完全不碰密钥**，专收硬盘上的明文资料原件——
    密钥一时取不到时也能先把资料整理出来。绝不移动/删除原件，只读源、只拷出。"""
    h = harvest_from_wechat(dest_root, on_event=on_event)
    m = extract_to_markdown(h.dest_dir, on_event=on_event) if with_md else None
    return h, m


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--probe", action="store_true", help="只解密+提取+报数，不出文档、不留明文")
    ap.add_argument("--export", metavar="DIR", help="全自动出 Word 原始档案到该目录（分册 + 总目录）")
    ap.add_argument("--materials", metavar="DIR", help="不靠密钥·归集硬盘上的明文资料到该目录（图片/文档/音视频）并抽成 markdown")
    ap.add_argument("--wait", type=float, default=KEY_WAIT_SECONDS,
                    help="取钥等待窗口秒数（较早版本的微信期间点开任意聊天可触发库访问；较新版本可能取不到）")
    args = ap.parse_args(argv)

    if args.wait > 0:
        print(f"[提示] 正在取数据库密钥，最多等 {args.wait:.0f} 秒。"
              f"较早版本的微信点开任意一个聊天可加快；较新版本（4.1 起）可能取不到，届时可改用 --materials 归集明文资料（不需要钥匙）。", flush=True)

    def _on_status(attempt: int, remain: float) -> None:
        if attempt == -1:
            print("[取钥] 字面量法未果，转入暴力校验兜底（约 1~3 分钟）……", flush=True)
        else:
            print(f"[取钥] 第 {attempt} 次未取到，等微信访问一次库……剩余 {remain:.0f}s", flush=True)

    if args.export:
        try:
            written, stats = export_archive(args.export, wait_seconds=args.wait, on_status=_on_status)
        except RuntimeError as e:
            print(f"[未完成] {e}")
            return 2
        print("=== 微信聊天·原始档案 + 工作经验手册已导出 ===")
        print(f"提取文字   : {stats.messages} 条")
        if stats.archived_ok is not None:
            mark = "一致 ✅" if stats.archived_ok else "不一致 ❌"
            print(f"反向读回对账: 期望 {stats.archived_expected} / 实读 {stats.archived_readback} -> {mark}")
        print(f"输出目录   : {args.export}")
        for p in written:
            print(f"  · {os.path.basename(p)}")
        if stats.warnings:
            print(f"提醒（已绕过、不影响其余）: {len(stats.warnings)} 处")
            for w in stats.warnings:
                print(f"  ! {w}")
        print("（解密明文已即时清理，未落盘；落盘的只有 Word 成品）")
        return 0

    if args.materials:
        h, m = export_materials(args.materials)
        print("=== 微信资料整理（不靠密钥·硬盘明文资料）===")
        print(f"走过文件   : {h.scanned} 个")
        print(f"收进资料夹 : {h.collected} 份（{_human_size(h.bytes_collected)}）")
        for c in ("文档", "图片", "音频", "视频", "其它"):
            print(f"   - {c}: {h.by_category.get(c, 0)} 份")
        print(f"重复跳过   : {h.duplicates}   噪声跳过: {h.skipped_junk}   敏感不收: {h.skipped_sensitive}")
        if m is not None:
            print(f"抽成 markdown: {m.md_written} 篇（看过文档 {m.docs_seen} 份）")
            if m.media_transcribed:
                print(f"音视频转文字: {m.media_transcribed} 个（已并入「提取文字」）")
            if m.media_pending:
                print(f"音视频待转写: {m.media_pending} 个（本机没探到识别模型，装好后可再出文字）")
        for n in list(h.notes) + (list(m.notes) if m else []):
            print(f"  ! {n}")
        print(f"输出目录   : {h.dest_dir}")
        return 0 if h.collected or not h.notes else 2

    try:
        messages, stats = gather_messages(keep_decrypted=False, wait_seconds=args.wait, on_status=_on_status)
    except RuntimeError as e:
        print(f"[未完成] {e}")
        return 2

    print("=== 微信接入层·提取自检 ===")
    print(f"账号目录   : {stats.account_dir}")
    print(f"版本结构   : {stats.version}")
    print(f"联系人映射 : {stats.contacts}")
    print(f"消息库     : 解密 {stats.message_dbs_decrypted}/{stats.message_dbs_total} 个")
    print(f"提取文字   : {stats.messages} 条")
    if messages:
        chats = len({m.chat_id for m in messages})
        senders = len({m.sender_id for m in messages})
        sys_n = sum(1 for m in messages if m.is_system)
        ts = [m.timestamp for m in messages if m.timestamp]
        span = ""
        if ts:
            a, b = safe_localtime(min(ts)), safe_localtime(max(ts))  # 越界/损坏时间戳→None，跨度留空绝不崩
            if a:
                span = f"{a:%Y-%m-%d} ~ {(b or a):%Y-%m-%d}"
        print(f"会话数     : {chats}")
        print(f"发言人数   : {senders}")
        print(f"系统提示   : {sys_n} 条")
        print(f"时间跨度   : {span}")
    if stats.warnings:
        print(f"提醒（已绕过、不影响其余）: {len(stats.warnings)} 处")
        for w in stats.warnings:
            print(f"  ! {w}")
    print("（解密明文已即时清理，未落盘）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
