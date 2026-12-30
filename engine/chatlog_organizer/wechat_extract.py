"""
微信 4.x 解密库 → 统一消息（接入层·平台专属的「读取与还原」部分）。

职责：从已解密的标准 SQLite 库里，读出聊天文字，并把内部编号还原成人能看懂的名字：
  · 联系人/会话库 → {内部标识: 备注名/昵称} 映射；
  · 消息库里每条记录的会话表名是 Msg_<md5(会话标识)>，反查还原会话对象；
  · 每条消息的 real_sender_id 经 Name2Id 表换成发送人标识，再换成显示名；
  · 只取「普通文字」「系统文字提示」以及可读的卡片/引用类文字，媒体类一律跳过。

产物是平台无关的 Message 列表，交给共用整理引擎。移植自本机已验证的旧实现，逻辑未变。
"""
from __future__ import annotations

import hashlib
import re
import sqlite3
import xml.etree.ElementTree as ET

from .models import Message


# 文字类与系统类消息的类型码（微信 4.x 实测）
TEXT_TYPES = {1, 822083633}
SYSTEM_TYPES = {10000, 570425393}
# 卡片/引用/链接等「正文里藏着可读文字」的 XML 类型码
XML_TEXT_TYPES = {
    419430449, 436207665, 452984881, 469762097, 486539313, 520093745,
    553648177, 587202609, 754974769, 771751985, 788529201, 805306417,
    838860849, 855638065, 905969713, 922746929, 973078577, 1040187441,
}
_MEDIA_PLACEHOLDERS = {"[图片]", "[视频]", "[文件]", "[语音]", "[表情]", "[动画表情]"}


def clean_text(text) -> str:
    if text is None:
        return ""
    if isinstance(text, bytes):
        for enc in ("utf-8", "gb18030", "latin1"):
            try:
                text = text.decode(enc)
                break
            except Exception:
                continue
        else:
            return ""
    text = str(text)
    text = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[\x01-\x08\x0B\x0C\x0E-\x1F]", "", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _xml_text(content: str) -> str:
    content = clean_text(content)
    if not content or not content.lstrip().startswith("<"):
        return content if content else ""
    try:
        root = ET.fromstring(content)
    except Exception:
        return ""
    preferred = []
    for tag in ("title", "des", "desc", "content", "refermsg", "displayname", "location", "label"):
        for node in root.iter(tag):
            v = clean_text(node.text)
            if v:
                preferred.append(v)
    if preferred:
        return "\n".join(dict.fromkeys(preferred))
    values = []
    for node in root.iter():
        v = clean_text(node.text)
        if v:
            values.append(v)
    return "\n".join(dict.fromkeys(values[:8]))


def _extract_room_sender(content: str) -> tuple[str, str]:
    """群消息正文常以「发送人标识:\\n正文」开头，拆出发送人。"""
    content = clean_text(content)
    if ":\n" in content:
        head, body = content.split(":\n", 1)
        if re.fullmatch(r"[A-Za-z0-9_@.\-]{3,80}", head):
            return head, body.strip()
    return "", content


def build_contact_map(contact_db: str | None, session_db: str | None,
                      on_warn=None) -> dict[str, str]:
    """{内部标识: 显示名}。联系人库为主，会话库补充会话标题/群名。

    名字还原是「锦上添花」——某个名字库损坏/读不出时只降级（名字少还原一些），绝不让它拖垮取消息正文。
    on_warn(msg)：可选回调，跳过坏库时如实报告一句。
    """
    names: dict[str, str] = {}

    def _warn(msg: str) -> None:
        if on_warn:
            on_warn(msg)

    if contact_db:
        con = sqlite3.connect(contact_db)
        con.row_factory = sqlite3.Row
        try:
            tables = [r[0] for r in con.execute("select name from sqlite_master where type='table'")]
            for table in tables:
                try:
                    cols = [r[1] for r in con.execute(f"pragma table_info({table})")]
                    user_col = next((c for c in cols if c.lower() in ("user_name", "username", "wxid")), None)
                    name_cols = [c for c in cols if c.lower() in ("remark", "remark_name", "nickname", "nick_name", "alias", "con_remark")]
                    if not user_col or not name_cols:
                        continue
                    qcols = ", ".join([user_col] + name_cols)
                    rows = con.execute(f"select {qcols} from {table}")
                    for row in rows:
                        user = clean_text(row[0])
                        if not user:
                            continue
                        for value in row[1:]:
                            nm = clean_text(value)
                            if nm and nm != user:
                                names[user] = nm
                                break
                except sqlite3.DatabaseError:
                    continue  # 单张表损坏只跳过该表，其余表照常
        except sqlite3.DatabaseError as e:
            _warn(f"联系人库读取异常，发送人名字可能少还原一部分（已继续）：{e}")
        finally:
            con.close()
    if session_db:
        con = sqlite3.connect(session_db)
        con.row_factory = sqlite3.Row
        try:
            tables = [r[0] for r in con.execute("select name from sqlite_master where type='table'")]
            if "SessionNoContactInfoTable" in tables:
                for row in con.execute("select username,session_title from SessionNoContactInfoTable"):
                    user, title = clean_text(row["username"]), clean_text(row["session_title"])
                    if user and title:
                        names.setdefault(user, title)
            if "SessionTable" in tables:
                cols = [r[1] for r in con.execute("pragma table_info(SessionTable)")]
                if "username" in cols and "last_sender_display_name" in cols:
                    for row in con.execute("select username,last_sender_display_name from SessionTable"):
                        user, title = clean_text(row["username"]), clean_text(row["last_sender_display_name"])
                        if user and title:
                            names.setdefault(user, title)
        except sqlite3.DatabaseError as e:
            _warn(f"会话库读取异常，会话标题可能少还原一部分（已继续）：{e}")
        finally:
            con.close()
    return names


def _read_one_db(db_path: str, contact_map: dict[str, str], on_warn=None) -> list[Message]:
    messages: list[Message] = []
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    src = db_path.rsplit("\\", 1)[-1].rsplit("/", 1)[-1]
    try:
        tables = [r[0] for r in con.execute("select name from sqlite_master where type='table'")]
        # rowid → 用户标识
        name_map: dict[int, str] = {}
        if "Name2Id" in tables:
            for row in con.execute("select rowid,user_name from Name2Id"):
                name_map[row["rowid"]] = row["user_name"]
        # 会话表名 Msg_<md5(用户)> → 用户标识
        table_to_chat: dict[str, str] = {}
        for user in set(name_map.values()):
            user = clean_text(user)
            if user:
                table_to_chat[f"Msg_{hashlib.md5(user.encode('utf-8')).hexdigest()}"] = user
        needed = {"local_id", "server_id", "local_type", "sort_seq", "real_sender_id",
                  "create_time", "message_content", "compress_content"}
        for table in sorted(t for t in tables if t.startswith("Msg_")):
            try:
                cols = set(r[1] for r in con.execute(f"pragma table_info({table})"))
                if not needed.issubset(cols):
                    continue  # 结构对不上就跳过（结构自适应：不硬性假设）
                chat_user = table_to_chat.get(table, "")
                chat_name = contact_map.get(chat_user, chat_user or table)
                sql = (f"select local_type,sort_seq,real_sender_id,create_time,message_content "
                       f"from {table} order by sort_seq")
                for row in con.execute(sql):
                    msg_type = int(row["local_type"] or 0)
                    content = clean_text(row["message_content"])
                    sender_user = name_map.get(row["real_sender_id"], "")
                    room_sender, body = _extract_room_sender(content)
                    if room_sender:
                        sender_user = room_sender
                        content = body
                    if msg_type in TEXT_TYPES or msg_type in SYSTEM_TYPES:
                        text = clean_text(content)
                    elif msg_type in XML_TEXT_TYPES:
                        text = _xml_text(content)
                    else:
                        text = ""
                    if not text or text in _MEDIA_PLACEHOLDERS:
                        continue
                    sender_name = contact_map.get(sender_user, sender_user or "未知")
                    messages.append(Message(
                        platform="wechat",
                        chat_id=chat_user or table,
                        chat_name=chat_name,
                        sender_id=sender_user,
                        sender_name=sender_name,
                        timestamp=int(row["create_time"] or 0),
                        text=text,
                        is_system=msg_type in SYSTEM_TYPES,
                        sort_seq=int(row["sort_seq"] or 0),
                        raw_type=msg_type,
                        source=src,
                    ))
            except sqlite3.DatabaseError as e:
                if on_warn:
                    on_warn(f"{src} 里某个会话表（{table}）读取异常，已跳过该会话、其余照常：{e}")
                continue  # 单张会话表损坏只丢这张，不连累同库其余会话
    finally:
        con.close()
    return messages


def extract_messages(message_dbs: list[str], contact_map: dict[str, str],
                     on_warn=None) -> list[Message]:
    """读出全部消息库 → 统一 Message 列表（未排序、未去重，交给整理引擎处理）。

    某个消息库整本打不开时跳过它、保住其余库，并经 on_warn 如实报告（不静默吞掉）。
    """
    out: list[Message] = []
    for db in message_dbs:
        try:
            out.extend(_read_one_db(db, contact_map, on_warn=on_warn))
        except sqlite3.DatabaseError as e:
            if on_warn:
                src = db.rsplit("\\", 1)[-1].rsplit("/", 1)[-1]
                on_warn(f"消息库 {src} 整本打不开，已跳过、其余库照常导出：{e}")
            continue  # 个别库读失败不影响其余
    return out
