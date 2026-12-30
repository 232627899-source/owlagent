"""
统一消息模型——「整理引擎」与「平台接入层」之间的边界。

每个平台（微信 / 企业微信 / 钉钉 / 飞书 …）的接入层各自把本平台的原始数据，转成下面这同
一种 Message 结构；之后的清洗、去重、按人筛选、分组排序、出文档，全部只认这个结构，与具体
平台无关。这样整理引擎写一次，四个平台共用；新增平台只补一个接入层即可。
"""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field


def safe_localtime(ts) -> "dt.datetime | None":
    """把 Unix 时间戳安全转成本地时间：空 / 负数 / 越界 / 损坏一律返回 None，绝不抛。

    Windows 上 datetime.fromtimestamp 对负数与超大值会抛 OSError[Errno 22]——聊天记录来源庞杂
    （不同版本微信库、导出的 Word/CSV/HTML，秒与毫秒/微秒常混用），一条坏时间戳绝不能崩掉整份
    整理 / 手册（本模块「附赠品绝不连累主产出」的铁律）。毫秒 / 微秒 / 纳秒级先按千进制降幂落回
    合理秒区间再转（尽量还原真实日期，而非直接丢成「时间未知」）。整理引擎里所有「时间戳→时间」
    的转换都必须走这里，杜绝「某处忘了兜底」的漏网点（§同一逻辑只留一处 / 一类毛病同类处一起修）。"""
    try:
        n = int(ts)
    except (TypeError, ValueError):
        return None
    if n <= 0:  # 0＝无时间戳（各处本就当「时间未知」），负数＝损坏——都不转
        return None
    while n > 100_000_000_000:  # 约公元 5138 年（秒）——超过必是更细粒度单位（毫秒/微秒/纳秒），降幂归秒
        n //= 1000
    try:
        when = dt.datetime.fromtimestamp(n)
    except (OSError, OverflowError, ValueError):  # 极端值仍越界：当「时间未知」，绝不抛
        return None
    return when if when.year <= 3000 else None  # Windows 本来就转不出 3000 年以后的时间；macOS / Linux 能转，得同样当坏戳


@dataclass
class Message:
    """一条聊天消息（已是纯文本，平台无关）。"""
    platform: str          # 来源平台："wechat" / "wecom" / "dingtalk" / "feishu"
    chat_id: str           # 会话内部标识（同一会话归并用）
    chat_name: str         # 会话显示名（联系人备注名 / 群名 / 会话标题）
    sender_id: str         # 发送人内部标识（按人筛选 / 去重用）
    sender_name: str       # 发送人显示名（备注名 / 昵称）
    timestamp: int         # 发送时间（Unix 秒）
    text: str              # 纯文本正文（已清洗）
    is_system: bool = False  # 是否系统文字提示（如「你已添加对方为好友」）
    sort_seq: int = 0      # 平台内排序序号（同秒消息保序）
    raw_type: int = 0      # 平台原始消息类型码（保留以便排查，不参与展示）
    source: str = ""       # 来源库/文件名（可追溯）

    def time_text(self) -> str:
        t = safe_localtime(self.timestamp)
        return t.strftime("%Y-%m-%d %H:%M:%S") if t else ""

    def dedup_key(self) -> tuple:
        """完全重复判定键：会话+时间+发送人+正文 全同即视为重复。"""
        return (self.timestamp, self.chat_id, self.sender_id, self.text)


@dataclass
class Conversation:
    """按会话分组后的结果（整理引擎产物，供出文档用）。"""
    chat_id: str
    chat_name: str
    messages: list[Message] = field(default_factory=list)

    @property
    def count(self) -> int:
        return len(self.messages)

    @property
    def time_range(self) -> tuple[int, int]:
        if not self.messages:
            return (0, 0)
        ts = [m.timestamp for m in self.messages if m.timestamp]
        if not ts:
            return (0, 0)
        return (min(ts), max(ts))
