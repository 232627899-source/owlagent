"""工具指南按本轮可用工具裁剪（2026-09-16 优化盘点）的行为测试。

为什么要有这道测试：TOOL_GUIDE 是每轮都注进系统提示的 41468 字，其中「操作电脑」那 8105 字
只有在用户**本会话显式打开开关**时才用得上（网页对话默认关；定时任务 / 外部通道 / 接口服务一律不授予）。
裁掉它省下每轮两成预填充——但**裁剪是减法，减错一个字就是弱化能力（铁律 0）**，所以这里逐条钉死：

  ① 工具还在 → 讲它的那段一字不少（有任一操作电脑工具暴露时，整篇逐字节等于 TOOL_GUIDE）；
  ② 不告诉我这轮有哪些工具 → 原样给整篇（老调用方零回归）；
  ③ 只减「操作电脑」这一块，且减的正是那一块（长度差＝该块长度，剩下的部分逐字节仍是原文的其余部分）；
  ④ **这一块不许混进别的工具**：块里提到的工具名必须全部落在「操作电脑」这几件之内——
     一旦有人把讲 make_document / write_file 的句子写进这块，它会随块被裁掉＝丢规矩，本条当场红；
  ⑤ 名单不许两处各写一份：TOOL_GUIDE_OPERATE_TOOLS 必须与工具注册表里 gated=operate/operate_act 的那几件**完全相等**。
"""
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import prompt as P  # noqa: E402
from owlagent_engine import tools as T  # noqa: E402


class ToolGuideTrimTest(unittest.TestCase):
    def test_1_有操作电脑工具时一字不少(self):
        """铁律 0：工具还在，讲它的那段就必须还在；工具全在时逐字节等于整篇。
        （2026-09-25 F-04 起另有「只讲写文件 / 跑命令…的那几句」按本轮工具减——只给操作电脑工具时那几句会减，但操作电脑这块一字不少。）"""
        for name in P.TOOL_GUIDE_OPERATE_TOOLS:
            self.assertIn(P.TOOL_GUIDE_OPERATE, P.tool_guide_for({name}), f"暴露了 {name} 却把它的指南裁掉了")
        self.assertEqual(P.tool_guide_for(set(T.TOOLS)), P.TOOL_GUIDE, "工具全在时必须逐字节等于整篇")

    def test_2_没告诉工具集时原样给整篇(self):
        """老调用方（不传 exposed_tools）逐字节零回归。"""
        self.assertEqual(P.tool_guide_for(), P.TOOL_GUIDE)
        self.assertEqual(P.tool_guide_for(None), P.TOOL_GUIDE)

    def test_3_只减那一块且减的正是那一块(self):
        names = {"make_document", "web_search"}
        trimmed = P.tool_guide_for(names)
        # 2026-09-25 F-04：减的＝操作电脑这一块 + 只讲本轮没有的工具的那几句（见 test_tool_only_trim），一个字不多减
        absent = [span for need, span in P.TOOL_ONLY_SPANS if not names & set(need)]
        # 2026-09-28：套在一整段里的小句随外层整段一起删，只算外层（不然同一截字数算两遍）
        outer = [x for x in absent if not any(x != y and x in y for y in absent)]
        self.assertEqual(len(P.TOOL_GUIDE) - len(trimmed), len(P.TOOL_GUIDE_OPERATE) + sum(len(x) for x in outer))
        # 剩下的必须正好是「原文去掉这几块」——不是别处少了一句凑出来的同样长度
        self.assertEqual(trimmed, P.trim_tool_only(P.TOOL_GUIDE.replace(P.TOOL_GUIDE_OPERATE, "", 1), names))
        self.assertIn(P.TOOL_GUIDE_OPERATE, P.TOOL_GUIDE, "那一块必须原样嵌在整篇里（切出去时正文不许改一个字）")
        self.assertGreater(len(P.TOOL_GUIDE_OPERATE), 5000, "块小得不正常——多半是被谁截短了")

    def test_4_那一块里不许混进别的工具(self):
        """裁剪整块进行，所以块里**只**允许出现操作电脑那几件工具的名字。

        真实踩过的反例（本次设计时量出来的）：「绝不空口说已生成」讲的其实是 make_document、
        「绝不限字数绝不偷工」是通用铁律，它们都只是顺带提了一句 write_file——
        这类段落一旦被当成文件工具专属段裁掉，就是把哪一面都成立的规矩弄丢了。
        """
        allowed = set(P.TOOL_GUIDE_OPERATE_TOOLS)
        mentioned = {n for n in T.TOOLS if re.search(r"\b" + re.escape(n) + r"\b", P.TOOL_GUIDE_OPERATE)}
        self.assertEqual(mentioned - allowed, set(),
                         "「操作电脑」块里提到了块外的工具——它会随块一起被裁掉，那段规矩就丢了；"
                         "要么把那句挪出这一块，要么这一块不能整块裁")

    def test_5_名单与工具注册表对得上(self):
        """唯一真源在 tools.py 的 gated 标记；这里的名单只是引用，对不上当场红。"""
        from_registry = {n for n, t in T.TOOLS.items() if t.get("gated") in ("operate", "operate_act")}
        self.assertEqual(set(P.TOOL_GUIDE_OPERATE_TOOLS), from_registry,
                         "操作电脑的工具名单在提示词与工具注册表两处不一致——名单只许有一处真源")

    def test_6_裁剪依据就是真发给模型的那份清单(self):
        """agent.py 传进来的工具名取自 tool_specs_openai()——提示词那边绝不另写一份「大概有哪些工具」的猜测。

        这里钉的是「同一把闸」这件事：真发给模型的清单里有操作电脑工具时，按它裁出来的就是整篇。
        """
        specs = {s["function"]["name"] for s in T.tool_specs_openai() if s.get("type") == "function"}
        self.assertTrue(specs, "工具清单不该是空的（空了说明这条用例在空跑）")
        expect_full = bool(specs & set(P.TOOL_GUIDE_OPERATE_TOOLS))
        self.assertEqual(P.tool_guide_for(specs) == P.TOOL_GUIDE, expect_full,
                         "按真发给模型的清单裁剪，结果必须与「清单里有没有操作电脑工具」一致")
        from unittest.mock import patch
        from owlagent_engine import agent
        sent = []
        def respond(*args, **kwargs):
            sent.extend(s["function"]["name"] for s in kwargs["tool_specs"])
            yield {"type": "text", "text": "好"}
            return "好", []
        with patch.object(agent, "_one_openai_call", respond), \
             patch.object(agent, "build_system_prompt_parts", wraps=P.build_system_prompt_parts) as build:
            list(agent.run_agent([{"model":"gpt-5","baseURL":"https://example.invalid"}],
                                 [{"role":"user","content":"请查网页"}]))
        self.assertTrue(sent)
        self.assertEqual(set(sent), build.call_args.kwargs["exposed_tools"])

    def test_7_默认没授操作电脑时系统提示真的变短(self):
        """端到端：默认配置（操作电脑默认关）下走 build_system_prompt，整段必须短掉那一块。"""
        full = P.build_system_prompt(exposed_tools=set(T.TOOLS))
        lean = P.build_system_prompt(exposed_tools=set(T.TOOLS) - set(P.TOOL_GUIDE_OPERATE_TOOLS))
        self.assertEqual(len(full) - len(lean), len(P.TOOL_GUIDE_OPERATE),
                         "macOS / Linux 另有一句对应说明，也只在授了操作电脑时才给；Windows 上这一句是空的")
        self.assertIn(P.TOOL_GUIDE_OPERATE, full)
        self.assertNotIn(P.TOOL_GUIDE_OPERATE, lean)
        # 不传 exposed_tools 的老调用方：整段仍与「全给」逐字节一致
        self.assertEqual(P.build_system_prompt(), full)


if __name__ == "__main__":
    unittest.main()
