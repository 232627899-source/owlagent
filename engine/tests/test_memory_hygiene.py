# -*- coding: utf-8 -*-
"""门禁：记忆五「用前存在性校验·防过时」+ 记忆七「不该存清单」——引擎侧提示纪律守卫。

这两条是「纪律型」需求（需求文档第三章只给记忆一/二/三/六列了验收标准，五/七落在
「在记忆工具说明里明确…」这一层），本质是把行为规范**钉进模型每轮都看得到的系统提示与
remember 工具说明**，而不是新造一套会连累对话的运行时逻辑。故本门禁用「源码/提示守卫」焊死：

  记忆七·不该存清单：别把长期记忆当无所不装的杂物箱——① 一次性任务细节/临时会话状态不存；
    ② 当前对话/附件/知识库里就能直接读到的内容不存（要用时现读）；③ 重复信息不存；想存这类先反问
    「真正值得长期记住的是什么」。（其中「不存重复」这一半，后端 filterUncovered 已在写入前
     确定性去重兜底；这里守的是让模型**主动**不去存那些不该存的，从源头少产生垃圾候选。）

  记忆五·防过时：记忆是写入那一刻的快照、可能已过时。基于一条记忆向用户推荐/断言时——尤其它
    指向某个具体文件/路径/资源——先用文件工具核实它是否还在、是否还成立；对有时效性的信息（价格/
    版本/期限/「目前」状态）要么标明「当时记录、可能已变」要么重新核实，绝不把失效旧快照当当前事实。
    （刻意不做「注入时后端 fs.existsSync 自动标注」：云端模式后端跑在服务器上，记忆里的文件路径指的是
     用户本机，服务器上探测会探到错的盘——正确落点是让模型在**恰当的位置**用它自己的文件工具核实。）

钉死这些短语在场，防日后有人润色系统提示时把这两条纪律顺手删掉、导致记忆退化成杂物箱或拿旧快照误导用户。
"""
import unittest

from owlagent_engine import prompt
from owlagent_engine import tools
from owlagent_engine import autoextract


class TestNotToStoreListInPrompt(unittest.TestCase):
    """记忆七·不该存清单：系统提示（TOOL_GUIDE）里必须把「哪些不该记 + 先反问」讲给模型听。"""

    def test_tool_guide_states_not_to_store_list(self):
        guide = prompt.TOOL_GUIDE
        self.assertIn("不该存清单", guide)
        # 三类不该存都点名
        self.assertIn("临时上下文/会话状态", guide)       # 临时会话状态
        self.assertIn("直接读到的内容", guide)            # 当前资料能直接读出的
        self.assertIn("重复信息", guide)                  # 重复
        # 想存这类先反问「真正值得长期记住的是什么」
        self.assertIn("值得跨会话长期记住", guide)

    def test_remember_tool_description_states_not_to_store_list(self):
        spec = tools.TOOLS.get("remember")
        self.assertIsInstance(spec, dict)
        desc = spec["description"]
        self.assertIn("不该存清单", desc)
        self.assertIn("临时会话状态不存", desc)
        self.assertIn("直接读到的内容不存", desc)
        self.assertIn("重复信息不存", desc)
        self.assertIn("先反问", desc)  # 想存这类先反问「真正值得长期记住的是什么」


class TestAutoExtractHonorsNotToStoreList(unittest.TestCase):
    """记忆七要贯到「全链」：交互式 remember 与**后台自动提取**是两个写记忆的入口，
    不该存清单必须两处口径一致——否则手动这条不存、后台却把临时/重复内容抽进来，白治理。"""

    def test_autoextract_prompt_refuses_transient_and_duplicate(self):
        # _build_prompts 把「绝不抽」讲死；这里守它覆盖了不该存清单的关键几类。
        _system, user = autoextract._build_prompts("用户：我老板姓王\n助手：记住了")
        self.assertIn("不该存清单", user)
        self.assertIn("临时会话状态", user)               # ① 临时会话状态
        self.assertIn("就能直接查到的内容", user)          # ② 当前资料能直接读出的
        self.assertIn("重复的信息", user)                  # ③ 重复信息

    def test_autoextract_lists_known_and_refuses_semantic_dup(self):
        # 记忆页真实痛点（用户 2026-07-04）：同一件事换个说法被反复自动记。根治＝把「已经记住的」明列给提取模型，
        # 命令它「意思相同的、换个说法的同一件事也别再抽」。这里守：已记内容进了提示 + 语义去重强指令两处在场。
        existing = ["百财菜主营有机白菜", "用户汇报要 Word 不要 PPT"]
        system, user = autoextract._build_prompts("用户：我们家百财菜是做有机白菜的品牌\n助手：好的", existing=existing)
        self.assertIn("已经记住的", user)                  # 「已经记住的」段落在场
        self.assertIn("百财菜主营有机白菜", user)           # 已记内容逐条明列进提示
        self.assertIn("用户汇报要 Word 不要 PPT", user)
        self.assertIn("意思相同", user)                    # 语义去重强指令：意思相同也算重复
        self.assertIn("换了说法", user)                    # 不单看字面，换个说法也别再抽
        self.assertIn("意思相同", system)                  # system 也补一句强化（模型每轮都看得到）

    def test_autoextract_no_known_section_when_empty(self):
        # 向后兼容·零回归：没有已记内容（existing 空/None/全脏）时，提示里根本不出现「已经记住的」段，
        # 与升级前逐字节一致——绝不留悬空引用（不该在场的就别在场）。
        _s1, u_none = autoextract._build_prompts("用户：甲\n助手：乙")
        _s2, u_empty = autoextract._build_prompts("用户：甲\n助手：乙", existing=[])
        _s3, u_dirty = autoextract._build_prompts("用户：甲\n助手：乙", existing=["   ", 123, None])
        for u in (u_none, u_empty, u_dirty):
            self.assertNotIn("已经记住的", u)


class TestStalenessCheckInPrompt(unittest.TestCase):
    """记忆五·用前存在性校验/防过时：系统提示必须让模型「基于记忆推荐前先核实、别拿旧快照误导」。"""

    def test_tool_guide_states_verify_before_use(self):
        guide = prompt.TOOL_GUIDE
        self.assertIn("记忆五·防过时", guide)
        self.assertIn("写入那一刻的快照", guide)
        # 指向具体文件/资源时先核实——点名文件工具，落到「恰当位置用自己的工具核实」
        self.assertIn("指向某个具体文件/路径/资源", guide)
        self.assertIn("list_dir/read_file", guide)
        self.assertIn("先确认它现在是否还在", guide)
        # 时效信息：标明「当时记录、可能已变」或重新核实
        self.assertIn("时效性的信息", guide)
        self.assertIn("当时记录的、现在可能已变", guide)
        self.assertIn("绝不把可能已失效的旧记忆当成当前事实", guide)


class TestDisciplineReachesAssembledPrompt(unittest.TestCase):
    """两条纪律都要真进到拼好的系统提示里（不是写了个没被 build 进去的死字符串）。"""

    def test_both_disciplines_reach_system_prompt(self):
        sp = prompt.build_system_prompt()
        self.assertIn("不该存清单", sp, "拼好的系统提示应带记忆七·不该存清单")
        self.assertIn("记忆五·防过时", sp, "拼好的系统提示应带记忆五·防过时")
        self.assertIn("list_dir/read_file", sp, "拼好的系统提示应保留「用文件工具先核实」这一具体动作")


if __name__ == "__main__":
    unittest.main()
