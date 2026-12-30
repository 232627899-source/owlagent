# -*- coding: utf-8 -*-
"""门禁：篇18「编程＋操作电脑」——系统提示里这块能力的**用法指导 + 诚实边界**不能被悄悄抽掉。

为什么非钉不可：工具接好了、循环验通了（见 test_agent_coding_loop），但「模型到底知不知道要主动去用、
会不会假装运行」全靠系统提示这段话兜着。这段话有两个**互相矛盾又都必须满足**的硬要求，最容易被后来人改坏：
  ① 已授权时要**鼓励它真动手**（写文件→运行→看报错→改对→再跑），别只贴段代码；
  ② 又**绝不能把能力写死成无条件**——它必须自带「仅当你这次确实具备这些工具时才适用」的条件壳，
     否则一个**没授权终端**的普通用户，模型就会被提示误导、张嘴「我已经帮你运行了…」——直接踩「绝不编造」红线。
一旦有人把这段删了、或把条件壳去掉改成「你能在用户电脑上跑命令」这种无条件话术，门禁立刻报警。

这张门禁离线、确定、零副作用：只读 build_system_prompt() 拼出来的真 system 文本，断言几条**稳定关键短语**在场
（断言的是关键词不是整段措辞，留足润色空间、只拦真删真改语义的回归）。
"""
import unittest

from owlagent_engine.prompt import build_system_prompt


class TestCodingGuidanceInSystemPrompt(unittest.TestCase):
    def setUp(self):
        # 用真正的拼装入口取系统文本（顺带证明 TOOL_GUIDE 确实被 build_system_prompt 收进了 system）。
        self.sys = build_system_prompt(model="any-model")

    # ① 这段「操作电脑／写代码」指导确实在系统提示里（四个相关工具名都点到了）
    def test_coding_guidance_present(self):
        for kw in ("run_command", "write_file", "edit_file", "read_file"):
            self.assertIn(kw, self.sys, f"系统提示应包含操作电脑能力指导、点到工具 {kw!r}")
        self.assertIn("操作电脑", self.sys, "应有明确的「操作电脑／写代码」指导段")

    # ② 鼓励真动手干到完成（不是只贴代码）——这是「合一」体验的核心
    def test_guidance_pushes_real_iteration(self):
        self.assertIn("迭代到真正跑通为止", self.sys, "应指导模型写→跑→改→再跑、迭代到跑通")
        self.assertTrue(
            "甩一段代码" in self.sys or "别只在对话里讲解" in self.sys,
            "应明确反对「只贴段代码让用户自己跑」",
        )

    # ③ 【最关键】能力必须是**有条件**的：自带「仅当你具备这些工具时才适用」的壳——
    #    没授权的用户绝不会被提示误导去假装能跑命令（守「绝不编造」红线）
    def test_capability_is_conditional_not_unconditional(self):
        self.assertIn("仅当你这次确实具备", self.sys,
                      "操作电脑指导必须自带「仅当具备这些工具才适用」的条件壳，绝不能写成无条件能力")
        self.assertIn("没有这些工具就当本段不存在", self.sys,
                      "未授权时这段指导必须天然失效（明示「没有工具就忽略」）")
        # 未授权却被要求跑东西 → 要如实说没权限、绝不假装
        self.assertIn("绝不假装已经运行", self.sys,
                      "没授权时要如实告知没有运行权限、绝不假装运行过")

    # ⑤ 未授权时不止「说没权限」，还要告诉用户**怎么把它打开**：这是管理员在设置里开通的能力。
    #    背景——用户本人就是管理员兼主用户，旧话术「请到有权限的账号下使用」对他是**误导**
    #    （他不需要换账号、而是去设置翻一下「终端」开关）。新话术须给出可执行出路，否则等于白说。
    def test_unauthorized_guidance_explains_how_to_enable(self):
        self.assertIn(
            "管理员", self.sys,
            "未授权时应点明这是「管理员开通」的能力（不是模型能力不行、也不是让用户换账号去别处）",
        )
        self.assertIn(
            "开通", self.sys,
            "未授权时要给出可执行出路（管理员到设置打开「终端／电脑操作」开关来开通），别只撂一句「没权限」",
        )
        # 旧的误导话术「在有权限的账号下使用」绝不能再回潮——它让管理员本人找不到地方开
        self.assertNotIn(
            "在有权限的账号下使用", self.sys,
            "别再用「请到有权限的账号下使用」这种误导话术（管理员本人会被指向不存在的『别的账号』）",
        )

    # ⑥ 编程质量铁律：报错治根因不糊弄／改一处先摸全链／先读后改小而准／复合请求件件做完
    #    （从「做事的原则与经验总结」提炼进编程指导——见 principle_change_whole_chain / principle_honest_no_faking）。
    #    背景：这是用户反复踩过的两类真痛——「改了 A 漏了 B」的隐蔽回归，和把红灯捂掉／半成品当成品交的「假装完成」。
    #    工具接好、循环验通都不够，模型得在心法上知道「干得对」才不会一边迭代一边把根因糊掉。
    def test_coding_quality_principles_present(self):
        # (a) 报错要治根因，绝不靠注释掉检查／删断言／--no-verify 来假装通过（捂红灯＝更隐蔽的欺骗）
        self.assertIn("治根因", self.sys, "应指导『报错要治根因』，别只捂红灯糊弄")
        self.assertIn("--no-verify", self.sys,
                      "应明确反对『注释掉报错的检查／删失败的断言／加 --no-verify 跳过来假装跑通』")
        # (b) 改公用件／一类毛病要摸全链，别只改主路径漏旁路（防『改了 A 漏了 B』隐蔽回归）
        self.assertIn("改一处先摸全链", self.sys,
                      "应指导『改公用件／一类毛病要把所有同类、所有调用方一起改对』")
        # (c) edit_file 前先 read_file 看清、改动小而准、别顺手大改无关代码
        self.assertTrue(
            "先看清再动手" in self.sys or "改动小而准" in self.sys,
            "应指导『edit_file 前先 read_file 看清现状、改动小而准、别重构无关代码』",
        )
        # (d) 复合请求里的每件都要做完，别只做最显眼那件
        self.assertIn("件件做完", self.sys,
                      "应指导『用户一句话里的几件事都要件件做完，别悄悄漏掉』")

    # ④ 安全规矩在提示里被重申、且都是收紧而非放宽：确认闭环诚实、灾难永拒、读文件不绕 shell、绝不空口说已运行
    def test_safety_rules_reiterated(self):
        # 确认闭环诚实：「还在等确认」绝不能说成「已经运行了」
        self.assertIn("还在等用户确认", self.sys)
        self.assertIn("已经运行了", self.sys)
        # 灾难命令永远直接拒
        self.assertIn("灾难命令系统永远直接拒", self.sys)
        # 读文件走专用工具、别用 shell cat/type 绕（防泄密）
        self.assertIn("cat／type／dir", self.sys, "应指导读文件走 read_file、别用 shell 的 cat／type／dir 绕过敏感防护")
        # 绝不空口说「已运行」——没真调 run_command 拿到返回前一个字都不许说
        self.assertIn("没真调", self.sys)
        self.assertTrue(
            "已运行／已执行" in self.sys,
            "应有「没真调 run_command 拿到返回、就不许说已运行／已执行」的反编造铁律",
        )

    # ⑦ 需求不明确＝先规划、再开发：把活想透、写成内部「需求文档＋开发文档」蓝图，照着做到完、只交成品。
    #    背景（用户 2026-06-21 亲提）：含糊／复杂的编程活若不先想透就上手，成品往往偏题、半成品。
    #    要点同时有四条**互相牵制、缺一不可**的硬约束，最容易被后来人改坏成单纯「先写文档」：
    #      ① 需求不明确时要**先规划**（产出需求文档＋开发文档），别急着写第一行代码；
    #      ② 这两份是**内部蓝图**——**绝不中途打断用户去确认、绝不把文档发给用户**（用户要成品不要一堆文档，
    #         这和篇首『报真进度·别复读计划』一脉相承）；
    #      ③ 把蓝图当目标和验收标准、**一路做到完**，最后**只交可用成品**（＋一句话说清能干啥）；
    #      ④ **已明确的小改动别为规划而规划**（别过度设计）＋唯一例外：用户点名要文档本身时才把文档当成品交。
    #    任何一条被删（尤其把②改成「把需求文档发给用户确认」、或把④的「别过度设计」抽掉变成事事写文档），门禁报警。
    def test_plan_first_for_ambiguous_tasks_present(self):
        # ① 先规划、再开发：需求不明确时别急着上手
        self.assertIn("需求不够明确", self.sys,
                      "应指导『需求不明确的编程活要先想透、先规划，别急着写第一行代码』")
        self.assertIn("别急着上手写第一行代码", self.sys,
                      "应明确『需求不明确时别急着上手』")
        # 内部蓝图就是这两份文档
        self.assertIn("需求文档", self.sys, "规划要落成『需求文档』（要做成什么、什么才算做完）")
        self.assertIn("开发文档", self.sys, "规划要落成『开发文档』（分几步、什么结构、关键技术点）")
        # ② 内部蓝图：不打断用户确认、不发给用户（这是最易被改坏的一条）
        self.assertIn("绝不停下来让用户确认", self.sys,
                      "这两份是内部蓝图：中途绝不停下来让用户确认（别打断他、别走『发出去等批』老路）")
        self.assertTrue(
            "绝不把它们发给用户" in self.sys or "不发给用户" in self.sys,
            "内部蓝图绝不发给用户——用户要的是成品、不是一堆文档（守『报真进度·别复读计划』同一精神）",
        )
        # ③ 照蓝图做到完、最后只交可用成品
        self.assertIn("只把做好的成品交给用户", self.sys,
                      "应指导『照蓝图一路做到完，最后只把可用成品交给用户』，而非把中间文档丢给他")
        # ④ 已明确的小改动别为规划而规划（别过度设计）＋点名要文档时的唯一例外
        self.assertIn("别为规划而规划", self.sys,
                      "已经很明确的小改动别硬套文档流程、别为规划而规划（别过度设计）")
        self.assertIn("唯一例外", self.sys,
                      "应保留唯一例外：用户明确点名要『需求文档／开发文档』本身作为交付物时，才把文档当成品交")

    # ⑧ 把《做事的原则与经验总结》里**编程相关**的几条再焊进质量铁律（用户 2026-06-21 给了那份文档、明令『并入编程能力』）：
    #    (e) 改完真跑一遍冒烟（哪怕只改一个字）＋「测试通过≠真能用」要端到端真用；(f) 拿脏数据/边界验『数据处理』类；
    #    (g) 工程卫生——UTF-8 不乱码、路径可移植/相对地址不写死、参数化防命令注入/防路径穿越/多用户隔离。
    #    背景：这三条是那份原则文档里**最贴编程、且此前编程指导没明写**的——用户最重的「交付前自己真跑、别让他当测试员」
    #    (7e) 正落在 (e)。断言关键词、不锁整段措辞；任何一条被删，门禁立刻报警。
    def test_principles_doc_coding_rules_integrated(self):
        # (e) 改完冒烟（哪怕一个字）＋「测试通过≠真能用」＋ 端到端真用一遍（7e 用户最重的一条）
        self.assertIn("测试通过≠真能用", self.sys,
                      "应焊进『测试通过≠真能用』——测试只证逻辑对、还要端到端真用一遍看见真实结果")
        self.assertIn("哪怕只改了一个标点", self.sys,
                      "应指导『哪怕只改一个标点／一个字也要把受影响处真跑起来冒一次烟』(7e)")
        self.assertTrue(
            "端到端真用一遍" in self.sys,
            "应指导改动要端到端真用一遍、看见真实正确结果，绝不靠『应该行／大概率好了』就说做好了",
        )
        # (f) 数据处理类要拿脏数据／边界去验（光拿干净样本测必漏）
        self.assertIn("脏数据", self.sys,
                      "应指导『验数据处理类功能要专门拿脏数据、边界去试』，别只用干净样本")
        # (g) 工程卫生：UTF-8 ／ 可移植路径·相对地址 ／ 防命令注入·防路径穿越·多用户隔离
        self.assertIn("UTF-8", self.sys, "应指导『文本／文件一律 UTF-8、绝不回退老编码』防中文乱码丢字")
        self.assertIn("可移植", self.sys, "应指导『路径可移植、绝不写死绝对路径／固定网址端口』，换机/上云不废")
        self.assertIn("命令注入", self.sys, "应指导『参数一项项传、绝不拼整条命令』防命令注入")
        self.assertIn("路径穿越", self.sys, "应指导『拿用户输入拼路径先挡「返回上一级」』防路径穿越")


    def test_plan_iron_rule_overrides_persona(self):
        """2026-08-22 真机事故门禁：任何角色/人设都压不住「多步任务先挂计划」——
        人设开着时（品牌运营官曾把计划压掉→任务工作台消失、一遍直出），系统提示必须双保险：
        ①工具指引里的铁律句；②人设块紧跟的铁律回声。"""
        from owlagent_engine.prompt import build_system_prompt
        s = build_system_prompt(caller_system='你是「品牌运营官」。品牌的大管家和总调度。')
        self.assertIn('系统铁律', s)
        self.assertIn('coding_plan', s)
        self.assertIn('优先于任何角色姿态', s)
        # 铁律回声必须紧跟在人设文本之后（context 层内、人设不是最后一个字）
        self.assertLess(s.index('品牌运营官'), s.index('优先于任何角色姿态'))
        # 工具指引层的铁律也在（双保险）
        self.assertIn('人设只定你说话的口吻', s)


class TestPersonaTailAndKpCompliance(unittest.TestCase):
    """T121·人设尾注（角色设定不复述、要电话先调线索工具）+ 线索工具合规口径。"""

    def test_persona_tail_no_recite(self):
        sys_txt = build_system_prompt(caller_system="你是用户的品牌官。")
        self.assertIn("你是用户的品牌官。", sys_txt, "人设本体照旧在场（一个字没删）")
        self.assertIn("不要向用户复述", sys_txt, "角色设定不许复述")
        self.assertIn("已理解系统设定", sys_txt, "明确点名这句开场白是禁止的")
        self.assertIn("find_kp_contacts", sys_txt, "要电话时优先调线索工具")
        self.assertIn("coding_plan", sys_txt, "既有「先挂计划」铁律回声一字不动")

    def test_persona_tail_absent_without_persona(self):
        self.assertNotIn("不要向用户复述", build_system_prompt(), "没给人设时不注入这段（不占 token）")

    def test_kp_tool_description_compliance(self):
        from owlagent_engine.tools import TOOLS

        d = TOOLS["find_kp_contacts"]["description"]
        self.assertIn("合规", d, "描述必须点明数据合规可用")
        self.assertIn("不要自设隐私策略拒查", d, "禁止模型自作主张拒查")
        self.assertIn("绝不编造号码", d, "同时守住「查不到就说没有」的诚实底线")


if __name__ == "__main__":
    unittest.main()
