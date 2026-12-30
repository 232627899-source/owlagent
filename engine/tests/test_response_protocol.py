# -*- coding: utf-8 -*-
"""门禁：模块 H「统一应答协议」——需求文档第六章规定的「回答行为规范」必须真正注入到 system 提示里、绝不被悄悄抽掉。

为什么非钉不可：这套八步协议是整个升级的灵魂——它要让**记忆/知识库/技能真正、持续地生效**（绝不形同虚设、
回答绝不跑偏），并让每次回答都「直指本质·讲清依据来源·讲清适用边界·敢指出真问题」。它若被删、被改成无条件
照搬、或丢了关键约束，整个产品的「内行 AI」定位就垮了——而这一切都靠 build_system_prompt() 拼出来的那段
稳定层文本兜着。一旦有人改坏，这张门禁立刻报警。

这张门禁离线、确定、零副作用：只读 build_system_prompt() 拼出来的真 system 文本，断言几条**稳定关键短语**
在场（断言关键词而非整段措辞，留足润色空间、只拦真删真改语义的回归）。
"""
import unittest

from owlagent_engine.prompt import build_system_prompt


class TestResponseProtocolInSystemPrompt(unittest.TestCase):
    def setUp(self):
        # 用真正的拼装入口取系统文本（顺带证明 RESPONSE_PROTOCOL 确实被 build_system_prompt 收进了 system）。
        self.sys = build_system_prompt(model="any-model")

    # ① 协议这块整体在场、且是「实质性回答都要走」（不是可有可无的一句话）
    def test_protocol_present_as_global_rule(self):
        self.assertIn("统一应答协议", self.sys, "系统提示里必须有「统一应答协议」这块全局回答规范")
        self.assertIn("内行 AI", self.sys, "应点明定位是「内行 AI」（看透本质·对症下药·交付成品·可控落地），不是只讲正确废话")

    # ②【最关键·灵魂】检索优先·绝不漏召：让记忆/知识库/技能真正生效，绝不形同虚设、回答绝不跑偏。
    #    这是用户最在意的一条——库里明明有却没看、漏掉了，导致结论脱离企业真实情况，是绝不能犯的错。
    def test_retrieval_first_never_miss(self):
        self.assertIn("检索优先", self.sys, "第①步必须是『先查记忆/知识库/技能』的检索优先")
        self.assertIn("绝不漏召", self.sys, "必须强调『绝不漏召』——库里有就一定要召回用上")
        self.assertIn("形同虚设", self.sys, "必须焊死『记忆/知识库/技能绝不形同虚设』这条灵魂约束")
        self.assertIn("绝不跑偏", self.sys, "必须焊死『回答绝不跑偏、绝不脱离企业真实情况』")

    # ③ 联网兜底：内部资料能答就别强行联网；缺了再用 web_search 补（顺序与边界都要在）
    def test_web_search_as_fallback(self):
        self.assertIn("联网兜底", self.sys, "第②步应是『缺了再上网』的联网兜底")
        self.assertIn("web_search", self.sys, "联网兜底要点到 web_search 工具")
        self.assertTrue(
            "内部资料已能回答" in self.sys or "不强行联网" in self.sys,
            "应明确『内部注入资料已能回答时就不强行联网』——避免无谓联网、避免拿网文冒充企业资料",
        )

    # ③′ 联网检索词脱敏（开发文档 §10.3「检索词不得包含企业敏感信息」）——隐私红线：
    #    联网兜底是把企业问题发到外网搜，搜索词里绝不能夹带客户名单/内部财务/未公开产品战略/个人隐私，
    #    否则等于把企业私密泄到第三方搜索引擎。这条与「联网兜底」是一体两面：能上网补，但补的代价不能是泄密。
    def test_web_query_desensitization_boundary(self):
        self.assertIn("脱敏", self.sys, "联网兜底必须明确『联网检索词必须脱敏』（§10.3·防企业私密流到外网）")
        self.assertIn("企业敏感信息", self.sys, "必须点名『绝不把企业敏感信息放进搜索词』这条边界（§10.3）")
        self.assertTrue(
            "外泄" in self.sys or "外网" in self.sys,
            "必须讲清脱敏的目的是『绝不把企业私密外泄/发到外网』——客户名单/内部财务/未公开产品都不能进搜索词",
        )

    # ④ 直指本质的总结：每次回答先说穿要害，不复述过程
    def test_essence_summary_required(self):
        self.assertIn("直指本质", self.sys, "第③步必须有『直指本质的总结』——一句话点出本质/真正矛盾/关键决策点")

    # ⑤ 依据来源说明：结论分别基于 知识库/记忆/技能 ｜ 联网 ｜ 常识推断，来源可追溯、绝不编造
    def test_source_provenance_required(self):
        self.assertIn("依据来源", self.sys, "第④步必须有『依据来源说明』——讲清结论从哪来")
        self.assertTrue(
            "可追溯" in self.sys or "来源必须明确" in self.sys,
            "来源必须明确、可追溯",
        )
        self.assertIn("绝不编造来源", self.sys, "绝不把推断说成有据、绝不编造来源（守『绝不编造』红线）")

    # ⑥ 适用条件与边界：讲清在什么前提下成立、脱离后有什么风险
    def test_applicability_boundary_required(self):
        self.assertIn("适用条件", self.sys, "第⑤步必须有『适用条件与边界』——在什么前提/条件下成立")
        self.assertIn("边界", self.sys, "必须讲清边界：脱离前提会有什么不可控结果或风险")

    # ⑦ 改进意见：提出还需补充哪些信息、补齐后会更准
    def test_improvement_suggestion_required(self):
        self.assertIn("改进意见", self.sys, "第⑥步必须有『改进意见』——还需用户补哪些信息（阶段/客户/竞品/预算等）")

    # ⑧ 敢于指出真问题：用户诉求/判断本身错了要直说，给更合理替代，绝不顺着错误执行
    def test_dare_to_point_out_real_problem(self):
        self.assertIn("敢于指出真问题", self.sys, "第⑦步必须有『敢于指出真问题』——用户想法错了要直说")
        self.assertIn("绝不顺着错误执行", self.sys, "用户诉求本身错时要给替代建议，绝不顺着错误一路执行下去")

    # ⑧′【用户 2026-07-05】验证真实性的方法：AI 天生会因信息缺失/来源偏差/语义压缩/历史误解/统计误读/因果臆测，
    #    产出「看起来正确、实则错误」的输出。故每次实质性回答的最后，必须再给用户一条**能自行核实本次结论真伪的具体办法**，
    #    弥补 AI 先天缺陷、防止用户被"看似正确的错误答案"误导。这是第⑧步，被删/被改软了整条防线就垮，这张门禁钉死它在场。
    def test_verify_truth_method_required(self):
        self.assertIn("验证真实性的方法", self.sys, "第⑧步必须有『验证真实性的方法』——回答末尾给一条能自行核实结论真伪的具体办法")
        self.assertIn("看起来正确", self.sys, "必须点破 AI 会产出『看起来正确、实则错误』的输出（这正是要弥补的先天缺陷）")
        self.assertTrue(
            "信息缺失" in self.sys and "因果臆测" in self.sys,
            "要点明不准确的成因（信息缺失/来源偏差/语义压缩/历史误解/统计误读/因果臆测），别泛泛一句『请核实』",
        )
        self.assertTrue(
            "自行核实" in self.sys or "自行核实本次" in self.sys,
            "落点必须是『让用户能自行核实』本次结论——给可操作的核实办法，不是空泛口号",
        )

    # ⑨ 轻量豁免：寒暄/确认/闲聊/纯操作指令自动略过这套结构，别为套八步而啰嗦——防止把简单交互搞冗长。
    #    这条与上面所有「必须走八步」**互相牵制、缺一不可**，最易被后来人误删成「事事都套八步」。
    def test_lightweight_exemption_present(self):
        self.assertIn("轻量豁免", self.sys, "必须保留『轻量豁免』：寒暄/确认/闲聊/纯操作指令自动略过八步结构")
        self.assertTrue(
            "啰嗦" in self.sys or "简洁回答" in self.sys,
            "豁免的目的是『别为套八步而啰嗦冗长』——简单场景正常简洁回答",
        )

    # ⑩ 做不到就直说：检索不到、联网也查不到时如实说『暂无可靠依据』，绝不假装有依据（与『绝不编造来源』一体）
    def test_honesty_when_no_basis(self):
        self.assertIn("暂无可靠依据", self.sys, "查不到时要如实说『暂无可靠依据』并给下一步，绝不假装有依据")


class TestFileHonestyRule(unittest.TestCase):
    """门禁·T144「文件正文拿不到时必须如实说」（本卡的命门，比功能本身重要）。

    外部通道／定时任务里 allow_fs_read 恒 false、模型没有 read_file：拿不到那份文件的正文时，唯一正确做法是
    **明说读不到 + 给替代路径**，绝不能拿「正在读取…」这类过程话术占位（模型没有后台线程，说完这轮就结束了），
    更不能凭文件名编内容。这条规矩若被谁悄悄抽掉，产品当场退回「假装在读」的骗人态——本门禁立刻报警。
    """

    def test_file_honesty_rule_present(self):
        s = build_system_prompt(model="any-model")
        self.assertIn("读不到那份文件", s, "拿不到文件正文时必须如实说的规矩不能丢")
        self.assertIn("正在读取", s, "必须点名禁掉「正在读取…」这类过程话术（这句是禁令的一部分）")
        self.assertIn("**严禁**用「正在读取…」", s, "「正在读取…」必须以禁令形态出现，不能变成示范话术")
        self.assertIn("凭文件名", s, "还要明令：拿不到正文时绝不凭文件名／标题编造内容")

    def test_file_honesty_rule_in_fast_lane_too(self):
        """快通道压根不暴露工具，更需要这条守住诚实（约 200 字，开销可忽略）。"""
        self.assertIn("读不到那份文件", build_system_prompt(model="m", fast_lane=True))

    def test_alternative_paths_offered_not_just_apology(self):
        """铁律 0：如实说完就没了＝把「本来能做到的事」换成「做不到＋一句提示」。必须同时给真能走的替代路径。"""
        s = build_system_prompt(model="any-model")
        self.assertIn("transform_document", s, "读不到正文时要指出：工作区同名文件可用 transform_document 按名加工")
        self.assertIn("source_path", s, "替代路径要说清楚怎么走（按名 source_path），不能只说一句抱歉")

    def test_read_file_iron_law_is_capability_neutral(self):
        """【本对话已有的文件】那节的铁律改成能力中立：有 read_file 走①，没有就走回挂／transform_document。"""
        s = build_system_prompt(model="m", conversation_files=[{"name": "季度报告.docx", "ext": "docx"}])
        self.assertIn("季度报告.docx", s)
        self.assertIn("没有 `read_file`", s, "通道里没有 read_file 时必须给出另一条真能走的路")
        self.assertNotIn(
            "必须先用 `read_file` 把那个文件的真实内容读出来",
            s,
            "旧的单路铁律（只认 read_file）已被能力中立版取代——它正是通道里「正在读取…」话术的病根",
        )


if __name__ == "__main__":
    unittest.main()
