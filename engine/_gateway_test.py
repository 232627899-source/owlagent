# -*- coding: utf-8 -*-
"""离线回归测试：外部通道网关编排（owlagent_engine.gateway）——锁定配对审批、群@提及策略、
路由到 agent、会话键、端到端收发、微信适配器诚实占位。纯离线（MockAdapter + mock agent），
不依赖真实平台/模型/网络。
运行：cd engine && python _gateway_test.py  （临时脚本，跑完即删，不进发布）
"""
import sys
from owlagent_engine.gateway import Gateway, MockAdapter, InboundMessage, PairingRegistry, WeChatAdapter

ok = True


def check(name, cond):
    global ok
    if not cond:
        ok = False
    print(("PASS " if cond else "FAIL ") + name)


calls = []


def echo(text, session):
    calls.append((text, session))
    return "收到：" + text


# 1) owner 私聊 → 路由到 agent，会话键正确
ad = MockAdapter()
gw = Gateway(ad, echo, owner_ids={"owner1"})
out = gw.handle(InboundMessage(text="你好", user_id="owner1", chat_id="owner1"))
check("owner private routed", out is not None and out.text == "收到：你好")
check("agent called once", len(calls) == 1)
check("session key = mock:owner1", calls[-1][1] == "mock:owner1")

# 2) 陌生人首次 → 配对码提示，不路由到 agent
out2 = gw.handle(InboundMessage(text="hi", user_id="stranger", chat_id="stranger"))
check("stranger gets pairing prompt", out2 is not None and "配对码" in out2.text)
check("stranger NOT routed", len(calls) == 1)

# 3) 拥有者审批后 → 陌生人放行、路由
code = gw.pairing.request_code("stranger")  # 已 pending，返回同一码
approved = gw.pairing.approve(code)
check("approve returns user_id", approved == "stranger")
out3 = gw.handle(InboundMessage(text="在吗", user_id="stranger", chat_id="stranger"))
check("approved stranger routed", out3 is not None and out3.text == "收到：在吗")
check("agent called twice", len(calls) == 2)

# 4) 群消息未 @ → 不响应（群里只在被 @ 时说话）
out4 = gw.handle(InboundMessage(text="大家好", user_id="owner1", chat_id="g1", is_group=True, mentioned=False))
check("group w/o mention ignored", out4 is None)

# 5) 群消息 @ 了 → 路由
out5 = gw.handle(InboundMessage(text="@bot 帮我", user_id="owner1", chat_id="g1", is_group=True, mentioned=True))
check("group with mention routed", out5 is not None)

# 6) require_pairing=False → 陌生人直接路由
calls.clear()
gw2 = Gateway(MockAdapter(), echo, require_pairing=False)
out6 = gw2.handle(InboundMessage(text="hello", user_id="anyone", chat_id="anyone"))
check("no-pairing routes stranger", out6 is not None and len(calls) == 1)

# 7) run + inject 端到端 → adapter 收到回复
ad3 = MockAdapter()
gw3 = Gateway(ad3, echo, owner_ids={"me"})
gw3.run()
check("adapter started", ad3.started)
ad3.inject(InboundMessage(text="端到端", user_id="me", chat_id="me"))
check("end-to-end reply sent", len(ad3.sent) == 1 and ad3.sent[0].text == "收到：端到端")

# 8) 空回复 → 不发送
ad4 = MockAdapter()
gw4 = Gateway(ad4, lambda t, s: "", owner_ids={"me"})
gw4.run()
ad4.inject(InboundMessage(text="x", user_id="me", chat_id="me"))
check("empty reply not sent", len(ad4.sent) == 0)

# 9) 微信适配器诚实占位 → NotImplementedError（绝不伪造扫码/收发）
wx = WeChatAdapter()
raised = False
try:
    wx.get_qrcode()
except NotImplementedError:
    raised = True
check("wechat get_qrcode honest NotImplemented", raised)

# 10) 配对码错误 → None
pr = PairingRegistry()
check("approve bad code → None", pr.approve("BADCODE") is None)

# 11) 同一陌生人重复请求 → 同一配对码
pr2 = PairingRegistry()
check("same user → same pairing code", pr2.request_code("u1") == pr2.request_code("u1"))

print("ALL", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
