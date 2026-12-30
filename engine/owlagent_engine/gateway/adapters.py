"""平台适配器：MockAdapter（测试用）+ WeChatAdapter（个人微信骨架）。

各适配器把"某平台的真实收发协议"翻译成网关的平台无关接口（BaseAdapter）。
真实平台协议各异且部分需真机/凭据联调；本文件提供：
  - MockAdapter：完全离线，驱动编排逻辑端到端自测。
  - WeChatAdapter：个人微信骨架——接口契约齐备，真实协议方法诚实占位（绝不伪造扫码/收发）。
"""

from __future__ import annotations

from typing import Callable, Optional
from .core import BaseAdapter, InboundMessage, OutboundMessage


class MockAdapter(BaseAdapter):
    """离线测试适配器：用 inject() 模拟平台来消息，send() 把回复记进 sent 列表。"""

    platform = "mock"

    def __init__(self) -> None:
        self.sent: list[OutboundMessage] = []
        self._on_message: Optional[Callable[[InboundMessage], None]] = None
        self.started = False

    def start(self, on_message: Callable[[InboundMessage], None]) -> None:
        self._on_message = on_message
        self.started = True

    def send(self, msg: OutboundMessage) -> None:
        self.sent.append(msg)

    def stop(self) -> None:
        self.started = False

    # —— 测试驱动 ——
    def inject(self, msg: InboundMessage) -> None:
        """模拟平台收到一条消息，触发网关编排。"""
        if not self._on_message:
            raise RuntimeError("适配器尚未 start，无法注入消息")
        self._on_message(msg)


class WeChatAdapter(BaseAdapter):
    """个人微信适配器（骨架）。

    接入个人微信需要两段真实协议，均待方案选型与真机联调，故此处只立接口、诚实占位：
      1) 扫码登录：get_qrcode() 取登录二维码 → poll_login() 轮询扫码/确认状态 → 成功后保存会话。
      2) 消息收发：start() 监听新消息并归一化为 InboundMessage；send() 发送 OutboundMessage。

    ⚠️ 个人微信无官方 API，网页版早已失效；可用方案（第三方协议）各有封号风险/成本/依赖，
    需用户拍板后再接入。在此之前这些方法明确抛 NotImplementedError，绝不伪造二维码或假装收发
    （与后端 /api/channels 扫码端点的"诚实占位"一致）。
    """

    platform = "wechat"

    def __init__(self, credentials: Optional[dict] = None) -> None:
        self.credentials = credentials or {}
        self.logged_in = False

    _PENDING = "微信真实协议待方案选型与真机联调（个人微信无官方 API），框架已就绪，绝不伪造。"

    def get_qrcode(self) -> bytes:
        """取登录二维码（PNG 字节）。真实协议接入后实现。"""
        raise NotImplementedError("扫码登录：" + self._PENDING)

    def poll_login(self) -> str:
        """轮询扫码状态：waiting/scanned/confirmed/expired。真实协议接入后实现。"""
        raise NotImplementedError("扫码状态轮询：" + self._PENDING)

    def start(self, on_message: Callable[[InboundMessage], None]) -> None:
        raise NotImplementedError("微信消息监听：" + self._PENDING)

    def send(self, msg: OutboundMessage) -> None:
        raise NotImplementedError("微信消息发送：" + self._PENDING)
