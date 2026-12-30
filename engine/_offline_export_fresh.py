# -*- coding: utf-8 -*-
"""从明确指定的已解密 SQLite 目录导出聊天档案与经验手册。

    python _offline_export_fresh.py "输入目录" "输出目录" [--my-wxid 本人标识]

只读取输入目录中已有的 message_0.db 至 message_3.db。
_support 下的联系人和会话库可选。未指定本人标识时保留原有名称映射。
"""
import argparse
import datetime as dt
from pathlib import Path
import sys


def main(argv=None):
    parser = argparse.ArgumentParser(description="将指定的离线消息库整理到指定目录。")
    parser.add_argument("source", help="已解密的 SQLite 消息库目录")
    parser.add_argument("output", help="导出文档目录")
    parser.add_argument("--my-wxid", help="本人在此份数据中的标识，用于补充名称映射")
    args = parser.parse_args(argv)
    if not args.source.strip() or not args.output.strip():
        parser.error("必须明确指定输入目录和输出目录")
    source, output = Path(args.source), Path(args.output)
    if not source.is_dir():
        parser.error("输入目录不存在或不是目录")
    if output.exists() and not output.is_dir():
        parser.error("输出位置必须是目录")

    dbs = [source / f"message_{i}.db" for i in range(4)]
    msg_dbs = [str(db) for db in dbs if db.is_file()]
    if not msg_dbs:
        parser.error("输入目录未找到 message_0.db 至 message_3.db 中的任何消息库")

    def optional_db(name):
        path = source / "_support" / name
        return str(path) if path.is_file() else None

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from chatlog_organizer.wechat_extract import build_contact_map, extract_messages
    from chatlog_organizer.organize import organize
    from chatlog_organizer.chatlog_doc import build_archive, verify_archive
    from chatlog_organizer.experience import build_handbook

    warns = []
    cmap = build_contact_map(optional_db("contact.db"), optional_db("session.db"), on_warn=warns.append)
    if args.my_wxid:
        cmap.setdefault(args.my_wxid, "我")
    msgs = extract_messages(msg_dbs, cmap, on_warn=warns.append)
    if not msgs:
        parser.error("未读到可导出的消息，请检查输入目录和数据库格式")
    convs, _org = organize(msgs)
    files = build_archive(convs, base_title="微信聊天原始档案")
    ok, exp, got = verify_archive(files, convs)
    files.append(("微信聊天记录整理成工作经验.docx", build_handbook(msgs)))

    output.mkdir(parents=True, exist_ok=True)
    for name, data in files:
        (output / name).write_bytes(data)

    ts = [m.timestamp for m in msgs if m.timestamp]
    print("=== 离线全套导出完成 ===")
    print("联系人映射 :", len(cmap))
    print("提取消息   :", len(msgs))
    print("会话数     :", len({m.chat_id for m in msgs}))
    if ts:
        print("时间跨度   :", dt.datetime.fromtimestamp(min(ts)).date(), "~", dt.datetime.fromtimestamp(max(ts)).date())
    print("反向读回对账:", f"期望 {exp} / 实读 {got}", "一致 OK" if ok else "不一致 FAIL")
    print("预警       :", len(warns))
    print("输出目录   :", output)
    for name, _ in files:
        print("  ·", name)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()

