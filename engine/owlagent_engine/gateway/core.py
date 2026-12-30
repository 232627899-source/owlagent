"""外部通道网关 · 协议无关编排（05 篇模块 9/18 · 06 篇网关）。

把各平台适配器（微信/企业微信/Telegram…）接入 AI：
  - **适配器（Adapter）**负责"连接某平台、收发消息"——平台相关、各自实现。
  - **网关（Gateway）**负责平台无关的编排：消息进来 → 配对/审批 → @提及策略 → 路由到 agent → 回复发出。

设计要点（对齐文档）：
  - 配对/审批（08 篇 + 05 篇 161）：陌生外部用户首次来消息，生成一次性配对码，拥有者审批后才放行，
    防止任何人都能白嫖你的机器人。
  - @提及策略（05 篇 160）：群里默认只在被 @ 时说话，私聊总是响应。
  - 与具体协议解耦：编排逻辑可用 MockAdapter 端到端自测，不依赖真实平台/模型/网络。

净室红线：纯标准库，无第三方依赖（微信等真实协议在各 Adapter 子类里接入，且需选型/真机联调）。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Callable, Optional
import secrets


@dataclass
class InboundMessage:
    """平台 → 网关：一条入站消息（已由适配器归一化为平台无关结构）。"""

    text: str
    user_id: str  # 平台侧发送者唯一 ID
    user_name: str = ""
    chat_id: str = ""  # 会话/群/房间 ID（私聊可等于 user_id）
    is_group: bool = False
    mentioned: bool = False  # 群消息里是否 @ 了机器人
    platform: str = ""


@dataclass
class OutboundMessage:
    """网关 → 平台：一条出站回复。"""

    text: str
    chat_id: str
    reply_to: str = ""  # 可选：回复的目标用户 ID


# AgentRunner：输入(消息文本, 会话键) → 返回回复文本。
# 真实接入时用一个函数包装 run_agent：把 text 组成 user_messages、聚合流式 text 事件为完整回复。
AgentRunner = Callable[[str, str], str]


class BaseAdapter(ABC):
    """平台适配器接口：子类实现"连接平台、监听消息、发送消息"。"""

    platform: str = "base"

    @abstractmethod
    def start(self, on_message: Callable[[InboundMessage], None]) -> None:
        """开始监听平台消息；每收到一条就调用 on_message(InboundMessage)。"""

    @abstractmethod
    def send(self, msg: OutboundMessage) -> None:
        """把回复发回平台。"""

    def stop(self) -> None:  # 可选重写
        """停止监听、释放连接。"""


class PairingRegistry:
    """配对/审批：陌生用户首次来消息 → 生成一次性配对码 → 拥有者审批后放行。

    内存态（进程级）；真实部署可由网关持久化已批准名单。owner（拥有者自己）天然放行。
    """

    def __init__(self) -> None:
        self._approved: set[str] = set()
        self._pending: dict[str, str] = {}  # user_id -> code
        self._code_to_user: dict[str, str] = {}  # code -> user_id

    def is_approved(self, user_id: str) -> bool:
        return user_id in self._approved

    def request_code(self, user_id: str) -> str:
        """为某用户生成（或返回已存在的）一次性配对码。"""
        if user_id in self._pending:
            return self._pending[user_id]
        code = secrets.token_hex(3).upper()  # 6 位十六进制，易读
        self._pending[user_id] = code
        self._code_to_user[code] = user_id
        return code

    def approve(self, code: str) -> Optional[str]:
        """拥有者用配对码批准；成功返回被批准的 user_id，否则 None。"""
        key = code.strip().upper()
        user_id = self._code_to_user.get(key)
        if user_id is None:
            return None
        self._approved.add(user_id)
        self._pending.pop(user_id, None)
        self._code_to_user.pop(key, None)
        return user_id

    def revoke(self, user_id: str) -> None:
        self._approved.discard(user_id)


class Gateway:
    """协议无关的消息编排核心。

    用法：
        gw = Gateway(adapter, agent_runner, owner_ids={"me"})
        gw.run()                       # 启动监听（adapter.start）
        # 或单测：out = gw.handle(InboundMessage(...))
    """

    def __init__(
        self,
        adapter: BaseAdapter,
        agent_runner: AgentRunner,
        *,
        owner_ids: Optional[set] = None,
        require_mention_in_group: bool = True,
        require_pairing: bool = True,
        pairing: Optional[PairingRegistry] = None,
    ) -> None:
        self.adapter = adapter
        self.agent_runner = agent_runner
        self.owner_ids = set(owner_ids or ())
        self.require_mention_in_group = require_mention_in_group
        self.require_pairing = require_pairing
        self.pairing = pairing or PairingRegistry()

    def _session_key(self, msg: InboundMessage) -> str:
        platform = msg.platform or self.adapter.platform
        return f"{platform}:{msg.chat_id or msg.user_id}"

    def _allowed(self, user_id: str) -> bool:
        return user_id in self.owner_ids or self.pairing.is_approved(user_id)

    def handle(self, msg: InboundMessage) -> Optional[OutboundMessage]:
        """编排一条入站消息，返回要发送的回复（或 None 表示不响应）。可纯函数式单测。"""
        # 1) 群里默认只在被 @ 时说话（私聊总是响应）。
        if msg.is_group and self.require_mention_in_group and not msg.mentioned:
            return None

        # 2) 配对/审批：非拥有者且未批准 → 回配对码提示，不路由到 agent。
        if self.require_pairing and not self._allowed(msg.user_id):
            code = self.pairing.request_code(msg.user_id)
            return OutboundMessage(
                text=(
                    "你好，我是受保护的 AI 助手。请把这个配对码发给我的主人审批后再聊：\n"
                    f"配对码：{code}"
                ),
                chat_id=msg.chat_id or msg.user_id,
                reply_to=msg.user_id,
            )

        # 3) 放行：路由到 agent，得到回复。
        reply = self.agent_runner(msg.text, self._session_key(msg))
        if not reply:
            return None
        return OutboundMessage(text=reply, chat_id=msg.chat_id or msg.user_id, reply_to=msg.user_id)

    def _on_message(self, msg: InboundMessage) -> None:
        out = self.handle(msg)
        if out is not None:
            self.adapter.send(out)

    def run(self) -> None:
        """启动：让适配器开始监听，收到消息走编排。"""
        self.adapter.start(self._on_message)

    def stop(self) -> None:
        self.adapter.stop()
