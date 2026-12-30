"""只讲「按权限才给」的工具的句段：本轮这几件一件都没有就只删那一句（2026-09-25·自检 F-04）。

报告原话：系统提示多次要求 write_file / edit_file / run_command / edit_document / find_kp_contacts / rpa_run_status / browser，
本轮工具清单里却一件都没有——模型会规划注定走不通的路（先写文件再出稿、读回发现错用改文档修…），或口头答应做不到的事。
这里钉死：
  ① 工具全在 → 工具指南与每件工具的说明逐字节不变（铁律 0：工具在，讲它的那段一字不少）；
  ② 每段删减的锚点各只出现一次、不落在按需规则包里（规则包那边另有一套按需附上的口径）；
  ③ 一段只在它讲的那几件工具**一件都没有**时才删，有一件就整段照留；
  ④ 一段里顺带提到的别的工具必须登记在案——防止把讲别的工具的规矩随手删掉；
  ⑤ 工具说明的删减只删不加：删完的一定是原文的子序列；
  ⑥ 端到端：写文件 / 终端 / 大数据 / 流程状态 / 浏览器这几类开关都没开的一轮，系统提示与发给模型的工具说明里一次都不点名这些工具；
  ⑦ 角色尾注里「优先调用 find_kp_contacts」只在本轮真有这件工具时才说。
"""
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import prompt as P  # noqa: E402
from owlagent_engine import tools as T  # noqa: E402

ALL = set(T.TOOLS)
# 一段里除了它讲的那几件、还顺带提到的工具（登记在案 + 理由）：删这段不会丢这些工具的规矩
ALSO = {
    "【项目说明·项目级长期约定放这里】": {"remember"},  # 「这不是个人偏好、别记 remember」——只在能写项目说明时才成立
    "要**亲手写的 N 字成稿**就**分多次滚动地写**": {"make_document"},  # 写够后用 make_document 的 source_path 出稿——make_document 自己的规矩另在
    "\n\n**【改一份**已有**的文档＝调用 `edit_document`": {"make_document"},  # 与 make_document 的分界——那半边在 make_document 的规矩里另有
    "**【操作电脑／写代码＝真动手干到完成": {"read_file", "search_files", "list_dir", "send_file", "make_document"},  # 跑命令时的配套规矩
    "\n\n**【批量找客户电话·三条铁律】**": {"web_search"},  # 查不到时才建议改用 web_search 补查
    "【媒体报错带任务号】": {"make_image", "make_video", "make_speech", "make_music"},  # 「别重做一遍」只在有任务号可取回时才成立
    # 2026-09-28 本机自检 F-21（子代理只有查资料的工具）新登记的几段：
    "【严格遗忘·说忘真忘】": {"remember"},  # 「纠正时用 remember 覆盖、不要用 forget」——只在有 forget 时才需要分清这两件
    "【做 PPT 还是画图·铁律·最高优先】": {"web_search"},  # 「需要就先 web_search 取材」是做 PPT 的前一步，web_search 自己的规矩另在
    "**它会生成真文件并给用户下载卡片": {"write_file"},  # 套在里面的「write_file 写草稿只是攒料」那句另有自己的条目
    "\n\n**【整本翻译／校对／润色／逐字规整＝调用 `transform_document`": {"make_document", "write_file"},  # 与 make_document 的分界；超长原文先落盘那句另有条目
    "\n\n**【把上传的 PDF 保留原版式翻译、仍出 PDF": {"transform_document"},  # 与 transform_document 的分界——那半边在它自己的段里
    "\n\n**【多份合并成一份＝调用 `merge_documents`": {"transform_document", "make_document"},  # 「要改写就别用这两个」的指路
}
MISSING_GATES = {"fs_write", "shell", "bigdata", "rpa_status", "browser"}
MISSING_TOOLS = ("write_file", "edit_file", "run_command", "edit_document", "find_kp_contacts", "rpa_run_status", "browser")


def _names_in(text):
    return {n for n in ALL if re.search(r"(?<![A-Za-z0-9_])" + re.escape(n) + r"(?![A-Za-z0-9_.])", text)}


def _is_subsequence(small, big):
    it = iter(big)
    return all(ch in it for ch in small)


class ToolOnlyTrimTest(unittest.TestCase):
    def test_1_工具全在时一字不少(self):
        self.assertEqual(P.tool_guide_for(ALL), P.TOOL_GUIDE)
        self.assertEqual(P.trim_tool_only(P.TOOL_GUIDE, ALL), P.TOOL_GUIDE)
        for name, t in T.TOOLS.items():
            self.assertEqual(P.trim_tool_desc(name, t["description"], ALL), t["description"], f"{name} 的说明在工具全在时被改了")
        self.assertEqual(P.trim_tool_only(P.TOOL_GUIDE, None), P.TOOL_GUIDE, "不知道本轮有哪些工具→原样")

    def test_2_锚点唯一且不在按需规则包里(self):
        self.assertGreaterEqual(len(P.TOOL_ONLY_SPANS), 8, "删减表比设计时还少——多半被谁砍了")
        core_all = P.tool_guide_core(ALL)
        for need, span in P.TOOL_ONLY_SPANS:
            self.assertEqual(P.TOOL_GUIDE.count(span), 1, f"{need} 那段在指南里不是恰好一次")
            self.assertIn(span, core_all, f"{need} 那段落在按需规则包里了（包的附上口径另算，这里删不到）")

    def test_3_一件都没有才删_有一件就整段照留(self):
        for need, span in P.TOOL_ONLY_SPANS:
            without = ALL - set(need)
            self.assertNotIn(span, P.tool_guide_for(without), f"{need} 一件都没有时这段该删")
            for keep in need:
                self.assertIn(span, P.tool_guide_for(without | {keep}), f"本轮有 {keep}，讲它的那段却被删了")

    def test_4_顺带提到的别的工具都登记在案(self):
        for need, span in P.TOOL_ONLY_SPANS:
            also = next((v for k, v in ALSO.items() if span.startswith(k)), set())
            extra = _names_in(span) - set(need) - also
            self.assertEqual(extra, set(), f"{need} 那段还提到了 {extra}——删这段会把讲它们的规矩一起删掉；要么把那句挪出去，要么登记理由")

    def test_5_工具说明只删不加(self):
        for name, edits in P._DESC_TOOL_ONLY.items():
            desc = T.TOOLS[name]["description"]
            for need, old, new in edits:
                self.assertEqual(desc.count(old), 1, f"{name} 的说明里「{old[:16]}…」不是恰好一次（说明改过了？）")
                self.assertTrue(_is_subsequence(new, old), f"{name}：删完的「{new[:16]}」不是原文的子序列（只许删字不许加字）")
                trimmed = P.trim_tool_desc(name, desc, ALL - set(need))
                self.assertNotIn(old, trimmed)
                self.assertEqual(len(desc) - len(trimmed), len(old) - len(new))

    def test_6_端到端_这几类开关都没开的一轮一次都不点名(self):
        exposed = [n for n, t in T.TOOLS.items() if t.get("gated") not in MISSING_GATES]
        stable, volatile = P.build_system_prompt_parts(
            caller_system="你是首席品牌官。", memory_block="用户偏好 Word", model="m", image_tier="strong",
            conversation_files=[{"name": "项目说明.md", "ext": "md"}], exposed_tools=exposed, rule_packs=[])
        texts = {"系统提示": stable + "\n" + volatile}
        for n in exposed:
            texts["说明·" + n] = P.trim_tool_desc(n, T.TOOLS[n]["description"], exposed)
        for where, text in texts.items():
            leaked = _names_in(text) & set(MISSING_TOOLS)
            self.assertEqual(leaked, set(), f"{where} 里还点名了本轮没有的 {leaked}")

    def test_7_角色尾注里找客户电话只在有这件工具时说(self):
        with_kp, _ = P.build_system_prompt_parts(caller_system="你是销售助理。", exposed_tools=ALL, rule_packs=[])
        without_kp, _ = P.build_system_prompt_parts(caller_system="你是销售助理。", exposed_tools=ALL - {"find_kp_contacts"}, rule_packs=[])
        self.assertIn("优先调用 find_kp_contacts", with_kp)
        self.assertNotIn("find_kp_contacts", without_kp)
        self.assertIn("不要向用户复述", without_kp, "尾注其余部分一字不少")


if __name__ == "__main__":
    unittest.main()
