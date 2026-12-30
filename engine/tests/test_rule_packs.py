# -*- coding: utf-8 -*-
"""按需规则包（2026-09-23·自检方案 SP-01）门禁。

工具指南里只在某类活才用得上的几大段（短视频链接 / 海报 / PPT 写法 / 编程项目规矩）和浏览器描述里的批量抓取配方，
原文一字不改、只换位置给：稳定段留核心 + 一行索引，本轮话题相关的整段附进易变段，其余模型调 load_rules 取。
**这是挪位置不是删规矩（铁律 0）**，所以逐条钉死：
  ① 核心 + 各包＝原文一字不差（包是原文里的整段、核心是原文去掉这些整段）；老调用方（不传 rule_packs）整篇照旧；
  ② 每包只讲自己那几件工具——包里提到的工具都在白名单里（别把讲别的工具的规矩随包挪走、没附上时就丢了）；
  ③ 够得着：包的工具在这一轮 → 索引里列着它；话题相关 → 自动附上；load_rules 按名取回全文；
  ④ 缓存：稳定段不随「这一轮附了哪几包」变，包只进易变段；快通道一包都不附；
  ⑤ 浏览器描述去掉配方后仍带怎么用、安全规矩和指路一句，配方整段在 scrape 包里。
"""
import re
import unittest

from owlagent_engine import tools  # noqa: F401  先进 tools：它登记 scrape 包（也避免先导子模块的循环导入）
from owlagent_engine import prompt as P

ALL = set(tools.TOOLS)
NO_OPERATE = ALL - set(P.TOOL_GUIDE_OPERATE_TOOLS)


def _core_body(exposed):
    """稳定段里的工具指南去掉末尾那行索引＝纯核心。"""
    g = P.tool_guide_core(exposed)
    idx = P.rule_pack_index(exposed)
    return g[: -(len(idx) + 2)] if idx else g


class TestUnionIsOriginal(unittest.TestCase):
    def test_core_plus_packs_is_the_original_text(self):
        for exposed in (ALL, NO_OPERATE):
            full = P.tool_guide_for(exposed)
            rebuilt = full
            for key, spans in P._TG_SPANS.items():
                parts = []
                for a, b in spans:
                    i = full.index(a)
                    parts.append(full[i:full.index(b, i)])
                self.assertEqual("".join(parts), P._RULE_PACKS[key]["text"], "%s 包＝原文里那几整段按序拼起来（一字不改）" % key)
                self.assertGreater(len(P._RULE_PACKS[key]["text"]), 100 if key == "poster" else 400, "%s 包小得不正常——多半锚点切错了" % key)
                for part in parts:
                    self.assertEqual(full.count(part), 1)
                    rebuilt = rebuilt.replace(part, "", 1)
            self.assertEqual(rebuilt, _core_body(exposed), "核心＝原文去掉各包，别处一个字都不许少")

    def test_old_callers_unchanged(self):
        self.assertEqual(P.build_system_prompt_parts(exposed_tools=ALL), P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=None))
        st, _ = P.build_system_prompt_parts(exposed_tools=NO_OPERATE)
        self.assertIn(P.tool_guide_for(NO_OPERATE), st, "不传 rule_packs：整篇工具指南照旧在稳定段")


class TestPackBoundaries(unittest.TestCase):
    ALLOWED = {
        "video_link": {"parse_video_link", "web_search", "web_fetch"},
        "poster": {"make_image", "edit_image"},
        "ppt": {"make_document", "make_image"},
        "coding": {"edit_file", "write_file", "run_command", "read_file", "list_dir", "search_files", "delete_file",
                   "coding_plan", "browser", "send_file", "make_image", "make_video", "make_3d", "make_music", "make_speech"},
        "scrape": {"browser", "harvest", "video_comments", "web_search", "web_fetch", "make_document"},
        "delegate": {"delegate_task", "make_document"},
        "doc_images": {"make_document", "make_image"},
        # 提到 make_document 的只有「这类请求也不要改用 make_document」——只在整理聊天记录 / 汇编知识库时才有意义，随包正合适
        "chat_kb": {"organize_chat_records", "organize_materials", "make_knowledge_base_doc", "add_to_knowledge", "read_folder", "list_dir", "make_document"},
        "video": {"make_video"},
        "video_craft": {"run_command"},
    }

    def test_each_pack_only_talks_about_its_own_tools(self):
        for key, allowed in self.ALLOWED.items():
            txt = P._pack_text(P._RULE_PACKS[key])
            mentioned = {n for n in ALL if re.search(r"(?<![A-Za-z_])" + re.escape(n) + r"(?![A-Za-z_])", txt)}
            self.assertEqual(mentioned - allowed, set(),
                             "%s 包里讲到了白名单外的工具——没附上这包时那条规矩就丢了；要么挪回核心，要么说清为什么归这包" % key)

    def test_pack_list_is_what_we_expect(self):
        self.assertEqual(set(P._RULE_PACKS), {"video_link", "poster", "ppt", "delegate", "doc_images", "chat_kb", "coding", "scrape", "video", "video_craft"})

    def test_video_craft_contract_and_triggers(self):
        pack = P._RULE_PACKS["video_craft"]
        self.assertEqual(pack["tools"], ("run_command",))
        self.assertIsNot(pack, P._RULE_PACKS["video"], "新规则包必须独立于现有 video 包")
        for phrase in ("Blender", "分镜", "关键帧", "重渲染", "培训视频", "动画合成", "根据素材帮我剪辑一个介绍视频"):
            with self.subTest(trigger=phrase):
                picked = P.select_rule_packs([{"role": "user", "content": phrase}], ALL)
                self.assertIn("video_craft", picked)
        text = P._pack_text(pack)
        for required in (
            "分镜进入、打勾、高亮、演示", "真实存在的目标物体", "不得续用旧帧",
            "按采样点对齐", "不得靠在头尾补静音", "安全区", "特殊字形",
            "章节边界前后帧", "实际导出的成片", "studio-qa", "连续查看最终视频",
            "横躺", "transpose", "模糊", "黑边不等于修正方向", "修正并重新验收",
        ):
            self.assertIn(required, text)


class TestReachable(unittest.TestCase):
    def test_index_lists_only_packs_whose_tools_are_here(self):
        idx = P.rule_pack_index(ALL)
        for key in P._RULE_PACKS:
            self.assertIn("`%s`" % key, idx)
        self.assertIn("load_rules", idx)
        only_docs = P.rule_pack_index({"make_document", "web_search", "load_rules"})
        self.assertIn("`ppt`", only_docs)
        self.assertNotIn("`scrape`", only_docs, "这一轮没有浏览器，就不提抓取配方")
        self.assertEqual(P.rule_pack_index({"web_search"}), "")
        self.assertNotIn("load_rules", P.rule_pack_index({"make_document"}), "load_rules 被关掉时不教模型去调它")

    def _pick(self, *msgs, exposed=ALL, files=None):
        return P.select_rule_packs([{"role": r, "content": c} for r, c in msgs], exposed, files)

    def test_topic_keywords_attach_the_right_pack(self):
        self.assertIn("ppt", self._pick(("user", "帮我做一份 20 页的年终总结 PPT")))
        self.assertIn("poster", self._pick(("user", "设计一张开业海报，放上我们的二维码")))
        self.assertIn("video_link", self._pick(("user", "https://v.douyin.com/abc 帮我分析这个视频")))
        self.assertIn("coding", self._pick(("user", "写一个贪吃蛇网页小游戏")))
        self.assertIn("scrape", self._pick(("user", "把这个黄页网站上所有公司的电话抓下来")))
        self.assertEqual(self._pick(("user", "今天天气怎么样")), [], "闲聊一包都不附")

    def test_short_follow_up_keeps_the_pack(self):
        got = self._pick(("user", "做个产品发布会 PPT"), ("assistant", "已生成《产品发布会》PPT，共 14 页。"), ("user", "第 3 页换成图表"))
        self.assertIn("ppt", got)
        got2 = self._pick(("user", "设计海报"), ("assistant", "海报做好了。"), ("user", "再亮一点"))
        self.assertIn("poster", got2, "很短的追问看上一问与上一条回复")
        self.assertIn("ppt", self._pick(("user", "改一下标题"), files=[{"name": "年终总结.pptx", "ext": "pptx"}]), "本对话已有 PPT 文件")

    def test_only_packs_whose_tools_are_exposed(self):
        self.assertNotIn("scrape", self._pick(("user", "把评论都抓下来"), exposed={"make_document", "web_search"}))
        self.assertEqual(self._pick(("user", "做个 PPT"), exposed=set()), [])

    def test_load_rules_returns_full_text(self):
        for key, p in P._RULE_PACKS.items():
            out = tools.run_tool("load_rules", {"name": key})
            out = out[0] if isinstance(out, tuple) else out
            self.assertIn(p["text"].strip(), out, "%s：load_rules 取回的是整段原文" % key)
            for x in p.get("extra", []):
                self.assertIn(x.strip(), out, "%s：工具描述里挪来的那段也一起取回" % key)
        miss = tools.run_tool("load_rules", {"name": "不存在"})
        miss = miss[0] if isinstance(miss, tuple) else miss
        self.assertIn("没有叫「不存在」的规则包", miss)
        self.assertIn("ppt", miss, "叫不出名字时如实列出有哪些")


class TestCacheLayout(unittest.TestCase):
    def test_stable_segment_does_not_depend_on_attached_packs(self):
        a, va = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=[])
        b, vb = P.build_system_prompt_parts(exposed_tools=ALL, rule_packs=["ppt", "scrape"])
        self.assertEqual(a, b, "附哪几包只影响易变段，稳定段逐字节不变（缓存前缀跨轮不动）")
        self.assertNotIn(P._RULE_PACKS["ppt"]["text"], a, "稳定段里没有包的原文")
        self.assertIn(P._RULE_PACKS["ppt"]["text"].strip(), vb)
        self.assertIn(P._RULE_PACKS["scrape"]["text"].strip(), vb)
        self.assertNotIn(P._RULE_PACKS["ppt"]["text"].strip(), va)
        self.assertIn("【按需规则】", a)

    def test_fast_lane_attaches_nothing(self):
        st, vol = P.build_system_prompt_parts(fast_lane=True, exposed_tools=ALL, rule_packs=["ppt"])
        self.assertNotIn(P._RULE_PACKS["ppt"]["text"].strip(), st + vol)

    def test_fixed_prefix_really_shrinks(self):
        full, _ = P.build_system_prompt_parts(exposed_tools=NO_OPERATE)
        core, _ = P.build_system_prompt_parts(exposed_tools=NO_OPERATE, rule_packs=[])
        self.assertLess(len(core), len(full) - 12000, "工具指南里挪出去的该有一万二千字以上")

    def test_agent_loop_passes_rule_packs(self):
        from unittest.mock import patch
        from owlagent_engine import agent
        messages = [{"role": "user", "content": "请制作一份 PPT 演示文稿"}]
        def respond(*args, **kwargs):
            yield {"type": "text", "text": "收到"}
            return "收到", []
        with patch.object(agent, "_one_openai_call", respond), \
             patch.object(agent, "build_system_prompt_parts", wraps=P.build_system_prompt_parts) as build:
            list(agent.run_agent([{"model":"gpt-5","baseURL":"https://example.invalid"}], messages))
        params = build.call_args.kwargs
        self.assertIn("ppt", params["rule_packs"])
        self.assertIn("make_document", params["exposed_tools"])


class TestBrowserScrapePack(unittest.TestCase):
    def test_description_keeps_usage_safety_and_pointer(self):
        d = tools.TOOLS["browser"]["description"]
        self.assertIn("**安全要求（务必照做）**", d, "安全规矩留在描述里、每轮都在")
        self.assertIn("eval **只用于读取/取数**", d)
        self.assertIn("load_rules", d)
        self.assertNotIn("● **抓包自现", d)
        self.assertLess(len(d), 3500)

    def test_recipes_are_whole_in_the_pack(self):
        full = tools.BROWSER_DESC_FULL
        txt = P._RULE_PACKS["scrape"]["text"]
        self.assertIn("● **抓包自现", txt)
        self.assertIn("通用信息·线索采集", txt)
        self.assertIn("一律改用 `video_comments` 工具", txt, "抖音博主评论改走专用工具那句随配方进包")
        pointer_free = tools.TOOLS["browser"]["description"].split("（批量抓短视频评论、采集公司线索")[0]
        rebuilt = full
        for part in re.split(r"(?=—— \*\*通用信息·线索采集)", txt):
            self.assertEqual(rebuilt.count(part), 1)
            rebuilt = rebuilt.replace(part, "", 1)
        self.assertEqual(rebuilt, pointer_free, "描述核心 + 配方＝原描述一字不差")



class TestToolDescriptionPacks(unittest.TestCase):
    """工具自身描述里挪出去的长段（2026-09-23 第二轮）：描述核心 + 包里那段＝原描述一字不差；原处留指路；包交付时带上。"""

    def _pointer_free(self, name, marker):
        return tools.TOOLS[name]["description"].split(marker)[0]

    def test_make_image_design_sections_moved_verbatim(self):
        full = tools.MAKE_IMAGE_DESC_FULL
        extra = P._RULE_PACKS["poster"]["extra"]
        self.assertEqual(len(extra), 1)
        self.assertEqual(self._pointer_free("make_image", "（设计海报 / 宣传图 / 封面这类带文案的成品时") + extra[0], full, "核心 + 挪走那段＝原描述")
        d = tools.TOOLS["make_image"]["description"]
        for keep in ("transparent", "replace_index", "beyond_target", "make_document", "不挂任务计划"):
            self.assertIn(keep, d, "真实出图要用的简短指引留在描述里：%s" % keep)
        self.assertNotIn("按生图模型档位写", d, "不再保留旧的强弱档长模板")
        p = tools.TOOLS["make_image"]["parameters"]["properties"]
        self.assertIn("按用户原话", p["prompt"]["description"])
        self.assertNotIn("完整文案逐字写进来", p["prompt"]["description"], "不再要求叠写内置长提示")
        for text in (d, p["prompt"]["description"], P._RULE_PACKS["poster"]["text"]):
            self.assertIn("未明确指定", text)
            self.assertIn("自主规划", text)
            self.assertNotIn("文案和风格按用户原话", text)

    def test_make_video_reference_block_moved_verbatim(self):
        full = tools.MAKE_VIDEO_DESC_FULL
        core = self._pointer_free("make_video", "（多张参考图 / 参考视频 / 参考音频一起生视频")
        txt = P._RULE_PACKS["video"]["text"]
        i = full.index(txt)
        self.assertEqual(core, full[:i] + full[i + len(txt):], "核心＝原描述去掉那一段")
        self.assertIn("reference_last_images", txt)
        pp = tools.TOOLS["make_video"]["parameters"]["properties"]
        for k in ("ratio", "seconds", "generate_audio", "reference_video_url", "reference_audio_url"):
            self.assertTrue(pp[k]["description"], "比例 / 时长 / 配音 / 参考素材的限制在参数说明里照旧写着：%s" % k)

    def test_new_packs_attach_on_topic(self):
        pick = lambda s: P.select_rule_packs([{"role": "user", "content": s}], ALL)  # noqa: E731
        self.assertIn("video", pick("用这三张图和这段音乐做个 15 秒的宣传视频"))
        self.assertIn("delegate", pick("把这三个客户文件夹分别整理出要点，再汇总成一份报告"))
        self.assertIn("doc_images", pick("把刚才生成的图片放进这份 Word 报告里"))
        self.assertIn("chat_kb", pick("整理一下我和张总的微信聊天记录"))
        self.assertIn("poster", pick("做一张开业促销的朋友圈图"))


if __name__ == "__main__":
    unittest.main()
