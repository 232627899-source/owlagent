"""外部通道网关包（协议无关编排 + 平台适配器）。

  from owlagent_engine.gateway import Gateway, MockAdapter, InboundMessage
"""

from .core import (
    AgentRunner,
    BaseAdapter,
    Gateway,
    InboundMessage,
    OutboundMessage,
    PairingRegistry,
)
from .adapters import MockAdapter, WeChatAdapter

__all__ = [
    "AgentRunner",
    "BaseAdapter",
    "Gateway",
    "InboundMessage",
    "OutboundMessage",
    "PairingRegistry",
    "MockAdapter",
    "WeChatAdapter",
]
