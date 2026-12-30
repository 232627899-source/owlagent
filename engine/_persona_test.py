# -*- coding: utf-8 -*-
"""离线验证：角色/人设(caller_system)注入 build_system_prompt 的构造层正确性 + 身份红线不被覆盖。

对应 ⚠️“角色真按人设走”里**可离线验**的那一半：LLM 的实际表现仍需真机/真模型，
但“选中角色 → 人设文本被正确拼进 system，且不顶替 OwlAgent 身份”这一**构造层**可在此确定性验证。
运行：cd engine && python _persona_test.py
"""
from owlagent_engine.prompt import build_system_prompt, IDENTITY

_ok = True


def check(name, cond):
    global _ok
    print(("PASS " if cond else "FAIL "), name)
    _ok = _ok and bool(cond)


PERSONA = "你是科宏的变压器测温产品专家，回答专业、必要时给型号建议。"
MEM = "用户偏好：回答简洁；公司是杭州科宏。"

# 1) 带人设：输出含人设原文（注入成功）
s1 = build_system_prompt(caller_system=PERSONA, model="gpt-x")
check("人设文本被注入 system", PERSONA in s1)
# 2) 身份红线：人设是“叠加”而非“替换”——OwlAgent 身份仍在
check("OwlAgent 身份仍在(叠加非替换)", IDENTITY in s1)
# 3) 顺序：稳定身份位于人设之前（人设无法凌驾身份）
check("身份在人设之前(稳定层打底)", s1.index(IDENTITY) < s1.index(PERSONA))

# 4) 不带人设：身份在、不混入人设
s2 = build_system_prompt(caller_system=None, model="gpt-x")
check("无人设时身份仍在", IDENTITY in s2)
check("无人设时不混入人设文本", PERSONA not in s2)

# 5) 纯空白人设：被忽略，不产生脏空段（容错）
s5 = build_system_prompt(caller_system="   ", model=None)
check("空白人设被忽略且身份仍在", PERSONA not in s5 and IDENTITY in s5)

# 6) 记忆块与人设并存：各就各位（身份 < 人设 < 记忆）
s6 = build_system_prompt(caller_system=PERSONA, memory_block=MEM, model="gpt-x")
check("记忆块被注入", MEM in s6)
check("人设在身份之后", s6.index(IDENTITY) < s6.index(PERSONA))
check("人设在记忆之前(上下文层先于易变层)", s6.index(PERSONA) < s6.index(MEM))

print("ALL", "PASS" if _ok else "FAIL")
import sys

sys.exit(0 if _ok else 1)
