# -*- coding: utf-8 -*-
"""说明包「该附才附、一轮最多三包」（2026-09-26 本机自检 F-06：任何一个常见词出现就整包附上，一段自检长消息附了七包、
每轮多读一两万字）。钉死：
① 同时说到「要做的事」和「做的对象」（挨着说）才附；只是提到「电话 / 微信 / 知识库 / 截图」不附；分享链接这类强词单独出现照附；
② 一轮最多附三包全文，同分时先说到的在前；其余只列名字、告诉模型用 load_rules 取——原文一字不删，取回的是整段；
③ 本对话最近两份文件里有 PPT 时，「改一下标题」这类追问照附 PPT 写法；更早的 PPT 不再每轮都附；
④ 这一轮取不了全文（load_rules 被关掉）：照旧有词就附、不封顶（收紧只在能随取的时候做——绝不因此少给）。
"""
import unittest

from owlagent_engine import tools  # 先进 tools：它登记 scrape / video 两包（也避免先导子模块的循环导入）
from owlagent_engine import prompt as P

ALL = set(tools.TOOLS)
SELF_CHECK = ("请对 OwlAgent 做一次全面自检：检查各工具能不能用（读文件、截图、图片识别、知识库检索、微信通道、同时并行的子任务、"
              "python 环境、git 状态、电话号码打码、抖音链接解析），把问题汇总成报告。")
MANY = "用这三张图和这段音乐做个 15 秒的宣传视频，再做一张海报，把图片放进 Word 报告里，然后把这三个文件夹分别整理出要点"


def pick(text, exposed=ALL, files=None, history=()):
    msgs = [{"role": r, "content": c} for r, c in history] + [{"role": "user", "content": text}]
    return P.select_rule_packs(msgs, exposed, files)


class TestWhatAttaches(unittest.TestCase):
    def test_self_check_message(self):
        got = pick(SELF_CHECK)
        self.assertLessEqual(len(got), 3)
        for k in ("scrape", "video", "chat_kb", "coding", "doc_images"):
            self.assertNotIn(k, got, "自检长句里顺带提到的词不附：%s" % k)

    def test_real_requests_still_attach(self):
        cases = {
            "帮我抓这个博主所有视频评论": "scrape",
            "把这份 PPT 第三页改一下": "ppt",
            "设计一张开业海报": "poster",
            "https://v.douyin.com/abc 看看": "video_link",
            "整理一下我和张总的微信聊天记录": "chat_kb",
            "让这张图动起来": "video",
            "npm install 一直失败": "coding",
            "把刚才生成的图片放进这份 Word 报告里": "doc_images",
        }
        for text, key in cases.items():
            with self.subTest(text=text):
                self.assertIn(key, pick(text))

    def test_mere_mentions_do_not_attach(self):
        for text in ("我的电话是 13800000000，微信同号", "通过微信把知识库里的资料发我", "上次那张海报挺好看的",
                     "帮我写一篇小红书文案", "把这张截图放大一点"):
            with self.subTest(text=text):
                self.assertEqual(list(pick(text)), [])


class TestCapAndOverflow(unittest.TestCase):
    def test_three_at_most_in_the_order_mentioned(self):
        got = pick(MANY)
        self.assertEqual(list(got), ["video", "poster", "doc_images"], "同分时先说到的在前")
        self.assertEqual(got.overflow, ("delegate",))

    def test_overflow_is_listed_and_still_reachable(self):
        st0, _ = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=[])
        st, vo = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=pick(MANY))
        self.assertEqual(st, st0, "附几包、列几包都只动易变段（缓存前缀跨轮不动）")
        for k in ("video", "poster", "doc_images"):
            self.assertIn(P._RULE_PACKS[k]["text"].strip(), vo)
        self.assertNotIn(P._RULE_PACKS["delegate"]["text"].strip(), vo)
        self.assertIn("【本轮可能还用得上的规则包】`delegate`", vo)
        self.assertIn("load_rules", vo.split("【本轮可能还用得上的规则包】")[1])
        out = tools.run_tool("load_rules", {"name": "delegate"})
        self.assertIn(P._RULE_PACKS["delegate"]["text"].strip(), out[0] if isinstance(out, tuple) else out, "取回的是整段原文")
        _st, vo_fast = P.build_system_prompt_parts(fast_lane=True, exposed_tools=ALL, rule_packs=pick(MANY))
        self.assertNotIn("本轮可能还用得上的规则包", vo_fast, "快通道没有工具，一包都不提")


class TestRecentPpt(unittest.TestCase):
    def test_only_recent_ppt_counts(self):
        old = [{"name": "a.docx"}, {"name": "b.pdf"}, {"name": "年终总结.pptx"}]
        self.assertNotIn("ppt", pick("改一下标题", files=old), "更早的 PPT 不再每轮都附")
        self.assertIn("ppt", pick("改一下标题", files=[{"name": "年终总结.pptx"}, {"name": "a.docx"}]))
        self.assertNotIn("ppt", pick("今天天气怎么样", files=[{"name": "年终总结.pptx"}]), "有 PPT 也只在追问改它时附")

    def test_short_follow_up_reads_previous_turn(self):
        got = pick("再亮一点", history=[("user", "设计海报"), ("assistant", "海报做好了。")])
        self.assertIn("poster", got)


class TestWithoutLoadRules(unittest.TestCase):
    def test_old_rule_and_no_cap(self):
        no_lr = ALL - {"load_rules"}
        self.assertIn("scrape", pick("我的电话是 13800000000", exposed=no_lr), "取不了全文：照旧有词就附")
        self.assertGreater(len(pick(MANY, exposed=no_lr)), 3, "取不了全文：不封顶")
        self.assertEqual(getattr(pick(MANY, exposed=no_lr), "overflow", ()), ())


if __name__ == "__main__":
    unittest.main()
