"""第三份自检方案（2026-09-24）·给模型的说明「该附才附、说法一致」：
  · P04 编程规矩包只在真编程时挂：「测试 / 开发 / 页面 / 接口 / 部署 / 脚本 / 仓库 / 函数 / OwlAgent」这类做生意也天天说的词单独出现不再算；
    「编程可用的多模态模型清单」随编程规矩包走（按需规则包模式），模型调 load_rules("coding") 一并取回；
  · P08 出文件回合的气泡口径三处一致（不再一处写三样、两处写「只回一句」）。
"""
import json
import re
import unittest
from collections import Counter

from owlagent_engine import tools  # noqa: F401  先进 tools（它登记 scrape 包；先导子模块会循环导入）
from owlagent_engine import prompt as P

ALL = set(tools.TOOLS)

NOT_CODING = [
    "帮我审查一下 OwlAgent 这个系统、自己测试一下然后出一份优化升级方案",
    "下个月要开发几个新客户，帮我排个拜访计划",
    "做一份华东区的市场开发计划",
    "测试一下这个广告语的效果，给我三个备选",
    "写个 60 秒的短视频脚本，推我们的新品",
    "整理一份仓库管理制度",
    "给前端销售团队做个培训提纲",
    "品牌应用规范怎么写",
    "做一份 VLOOKUP 函数的使用说明给财务",
    "出一个小程序推广方案",
    "这个项目的接口人是谁，帮我写封邮件",
    "部署一下明天的工作安排",
    "这份 PPT 第三页的页面布局再大气一点",
    "品牌构建的五个阶段是什么",
    "OwlAgent 能帮我做什么",
    "把测试结果汇总成一份报告",
    "开发区的招商政策整理一下",
    "做一个游戏化营销方案",
    "系统升级之后怎么通知客户",
    "这个程序化投放的预算怎么分",
]
CODING = [
    "写一个贪吃蛇网页小游戏",
    "这段代码报错了，帮我看看",
    "帮我改一下网站首页的按钮颜色",
    "用 python 写个抓取商品价格的小工具",
    "给 OwlAgent 加功能：导出聊天记录",
    "网页打不开了一直白屏",
    "做一个预约挂号的微信小程序",
    "npm install 一直失败",
    "跑测试看看过没过",
    "写个登录页面",
]


class TestCodingPackTrigger(unittest.TestCase):
    def _pick(self, s):
        return P.select_rule_packs([{"role": "user", "content": s}], ALL)

    def test_business_talk_does_not_attach_coding(self):
        hit = [s for s in NOT_CODING if "coding" in self._pick(s)]
        self.assertEqual(hit, [], "做生意的日常说法不许挂上整包编程规矩（漏挂不丢能力：模型随时 load_rules 取）")

    def test_real_coding_still_attaches(self):
        miss = [s for s in CODING if "coding" not in self._pick(s)]
        self.assertEqual(miss, [], "真编程的说法照旧自动附上编程规矩")


class TestMediaBlockFollowsCodingPack(unittest.TestCase):
    MB = "【编程可用的多模态大模型（本系统已配置·做项目要主动用）】\n· 生图 make_image（模型 x）：…"

    def test_pack_mode(self):
        st, vo = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=[], media_block=self.MB)
        self.assertNotIn("编程可用的多模态大模型", st + vo, "这轮没挂编程规矩包：清单不附")
        st2, vo2 = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=["coding"], media_block=self.MB)
        self.assertEqual(st, st2, "稳定段不随附哪几包变（缓存前缀跨轮不动）")
        self.assertIn("编程可用的多模态大模型", vo2, "挂了编程规矩包：清单紧跟在包后面")
        self.assertLess(vo2.index("【本轮按需附上的规则·编程项目的规矩"), vo2.index("编程可用的多模态大模型"))

    def test_non_pack_paths_unchanged(self):
        st, _vo = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=None, media_block=self.MB)
        self.assertIn("编程可用的多模态大模型", st, "没开按需规则包的路径：照旧放稳定段，一字不变")

    def test_load_rules_coding_brings_media_list(self):
        tools.set_image_gen({"baseURL": "https://x", "model": "gpt-image-2"})
        try:
            out = tools.run_tool("load_rules", {"name": "coding"})
            out = out[0] if isinstance(out, tuple) else out
            self.assertIn("编程可用的多模态大模型", out, "模型自己调编程规矩包时一并拿到清单")
            other = tools.run_tool("load_rules", {"name": "ppt"})
            other = other[0] if isinstance(other, tuple) else other
            self.assertNotIn("编程可用的多模态大模型", other)
        finally:
            tools.set_image_gen(None)


class TestDeliverFileWordingConsistent(unittest.TestCase):
    def test_three_places_same_rule(self):
        guide = P.tool_guide_for(ALL)
        self.assertNotIn("只回一句简短的交付说明", guide, "不再和应答协议打架")
        self.assertIn("出文件的回合", P.RESPONSE_PROTOCOL)
        self.assertIn("一句直指本质的话、一条核实办法", guide)
        st, vo = P.build_system_prompt_parts(exposed_tools=ALL, memory_block="交付偏好：默认出 Word 存桌面")
        whole = st + vo
        if "【交付偏好·默认成文件】" in whole:
            self.assertNotIn("只留一句简短交付说明", whole)
            self.assertIn("同一口径", whole)


class TestPromptHygieneRatchets(unittest.TestCase):
    """P02/P03 棘轮：强调词只减不增；新写的规矩不许和已有的整句重复（几件工具共用的参数说明登记在册）。
    口径：全部工具都在、没开按需规则包时拼出的整段系统说明 + 全部工具说明书（模型一轮能看到的最大那份）。"""

    # 试运行开关（2026-09-27 起定时任务 / 方案卡 / 会诊三件也有）：同一份说明由 tools.py 一处注入到每件工具，登记在册
    SHARED_PARAM_DOCS = ('"},"save_to":', '"},"target_words":', '"},"id":{"type":"string","description":"流程ID', '"},"dry_run":')

    def _corpus(self):
        return P.build_system_prompt(exposed_tools=ALL) + chr(10) + json.dumps(tools.tool_specs_openai(), ensure_ascii=False)

    def test_emphasis_words_do_not_grow(self):
        c = self._corpus()
        self.assertLessEqual(c.count("最高优先"), 8, "「最高优先」只减不增：真冲突时听【规矩打架时听谁的】那张先后表")
        # 2026-09-26（自检 F-07）：上限收到实数 15——先后表已写明这两个标签的意思（必须做到、但压不过排在前面的几档），只许再减
        self.assertLessEqual(c.count("铁律"), 15, "「铁律」只减不增：新规矩写清要做到什么即可，别再加一档强调")

    def test_no_new_duplicate_long_sentences(self):
        # 断句：句号 / 叹号 / 问号 / 真换行，以及工具说明书 JSON 里转义的换行（反斜杠 + n）
        sents = [re.sub(r"\*\*|\s+", "", x) for x in re.split(r"[。！？\n]|\\n", self._corpus())]
        dup = [s for s, n in Counter(x for x in sents if len(x) >= 40).items() if n > 1 and not s.startswith(self.SHARED_PARAM_DOCS)]
        self.assertEqual(dup, [], "同一句规矩写了两遍（改一处漏一处的根）：只留一处真源")


if __name__ == "__main__":
    unittest.main()
