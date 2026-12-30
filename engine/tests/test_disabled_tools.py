# -*- coding: utf-8 -*-
"""门禁：逐工具「按角色开关」黑名单（用户 2026-07-04·工具/插件纳管）——
后端按「当前角色」下发 payload.disabled_tools（本轮要关掉的内置工具名），引擎把这些工具从**暴露给模型的
工具清单**里剔除，让「在插件页把某个工具关掉」真的生效（不是摆样子），且对话/外部通道/定时任务一处口径。

为什么非钉不可（安全先行·只减不增）：这道黑名单**只能让工具更少、绝不更多**——它绝不能变成放开高危工具的
后门。故除了「关掉的工具真的从 specs 消失」，还必须钉死：① 缺省空＝一个都不关（零回归）；② 加了黑名单后
的工具集永远是没加时的**子集**（只减不增）；③ 拿黑名单去「关」一个本就被 allow_* 关着的工具，绝不会把它
反而放出来；④ 未知名字宽容忽略；⑤ cli 真的从 payload 读到并应用；⑥ 两个 specs 函数源码都过这道黑名单。

做法（离线、确定、零网络）：直接调 tools.set_disabled_tools + tool_specs_openai/responses 断言名单增减；
再真驱动 cli.cmd_chat 喂带 disabled_tools 的 payload、run_agent 换假桩、快照 tools._DISABLED_TOOLS。
全程快照 / 还原模块级全局，绝不污染其它用例。
"""
import argparse
import contextlib
import inspect
import io
import json
import sys
import unittest

from owlagent_engine import cli, tools

_DUMMY_PROVIDERS = [{"type": "openai", "baseURL": "http://127.0.0.1:1", "apiKey": "x", "model": "m"}]


def _openai_names(specs):
    return {s["function"]["name"] for s in specs if s.get("type") == "function" and "function" in s}


def _responses_names(specs):
    return {s["name"] for s in specs if s.get("type") == "function" and "name" in s}


def _drive_chat(extra):
    """真跑 cli.cmd_chat（run_agent 换假桩、调用时快照 _DISABLED_TOOLS），返回快照集合。"""
    snap = {}

    def fake_run_agent(providers, messages, system, memory, skills):
        snap["disabled"] = set(tools._DISABLED_TOOLS)
        return iter(())

    req = {"providers": _DUMMY_PROVIDERS, "messages": [{"role": "user", "content": "你好"}]}
    req.update(extra)
    orig = cli.run_agent
    cli.run_agent = fake_run_agent
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(json.dumps(req))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_chat(argparse.Namespace())
    finally:
        cli.run_agent = orig
        sys.stdin = old_stdin
    return snap["disabled"]


class TestDisabledTools(unittest.TestCase):
    def setUp(self):
        self._snap_disabled = set(tools._DISABLED_TOOLS)
        self._snap_fs_read = tools._ALLOW_FS_READ
        tools.set_disabled_tools(None)  # 干净基线：不关任何工具
        tools.set_fs_read(False)  # read_file 默认不暴露（用来验「只减不增」）

    def tearDown(self):
        tools._DISABLED_TOOLS = self._snap_disabled
        tools.set_fs_read(self._snap_fs_read)
        tools.set_scheduling(False)
        tools.set_skill_creation(False)

    # ① 关掉的工具真的从两种 specs 里消失；没关的仍在（核心）
    def test_disabled_tool_hidden_from_both_specs(self):
        # 基线：make_document / web_search 都是无 gate 的常在工具，默认必在清单里
        base_oa = _openai_names(tools.tool_specs_openai())
        base_rp = _responses_names(tools.tool_specs_responses())
        self.assertIn("make_document", base_oa)
        self.assertIn("make_document", base_rp)
        self.assertIn("web_search", base_oa)

        tools.set_disabled_tools(["make_document"])
        oa = _openai_names(tools.tool_specs_openai())
        rp = _responses_names(tools.tool_specs_responses())
        self.assertNotIn("make_document", oa, "关掉的工具必须从 openai specs 消失")
        self.assertNotIn("make_document", rp, "关掉的工具必须从 responses specs 消失")
        self.assertIn("web_search", oa, "没关的工具不受影响，仍在清单里")

    # ② 缺省空＝一个都不关（零回归）；None / [] / '' 都归空集
    def test_default_empty_disables_nothing(self):
        for v in (None, [], "", "   ", (), set()):
            tools.set_disabled_tools(v)
            self.assertEqual(tools._DISABLED_TOOLS, set(), f"{v!r} 应归空集")
            self.assertIn("make_document", _openai_names(tools.tool_specs_openai()), "空黑名单绝不关任何工具（零回归）")

    # ③ 只减不增：加黑名单后的工具集永远是没加时的子集
    def test_only_subtracts_is_subset(self):
        before = _openai_names(tools.tool_specs_openai())
        tools.set_disabled_tools(["make_document", "web_search"])
        after = _openai_names(tools.tool_specs_openai())
        self.assertTrue(after <= before, "加黑名单只能让工具更少（子集），绝不更多")
        self.assertEqual(before - after, {"make_document", "web_search"}, "恰好少了被关的两个，别的一个不动")

    # ④ 拿黑名单去「关」一个本就被 allow_* 关着的高危工具，绝不会把它反而放出来（安全·只减不增）
    def test_disabling_a_gated_off_tool_never_reveals_it(self):
        # fs_read=False → read_file 本就不暴露
        self.assertNotIn("read_file", _openai_names(tools.tool_specs_openai()))
        tools.set_disabled_tools(["read_file"])  # 去关一个本就关着的
        self.assertNotIn("read_file", _openai_names(tools.tool_specs_openai()), "黑名单绝不能把被授权门关着的工具反而放出来")

    # ⑤ 字符串/列表两种形态都认；未知名字宽容忽略、不报错、不误伤
    def test_string_form_and_unknown_names(self):
        tools.set_disabled_tools("make_document， web_search")  # 中文逗号+空格
        self.assertEqual(tools._DISABLED_TOOLS, {"make_document", "web_search"})
        tools.set_disabled_tools(["没有这个工具xyz", 123, None, "make_document"])  # 混入非串/未知
        names = _openai_names(tools.tool_specs_openai())
        self.assertNotIn("make_document", names, "有效名字照常关")
        self.assertIn("web_search", names, "未知名字被忽略、绝不误伤其它工具")

    # ⑥ cli 真的从 payload.disabled_tools 读到并应用到模块开关；没这个字段则空集
    def test_cli_reads_disabled_tools_from_payload(self):
        got = _drive_chat({"disabled_tools": ["make_document", "make_image"]})
        self.assertEqual(got, {"make_document", "make_image"}, "cli.cmd_chat 必须把 payload.disabled_tools 应用到工具开关")
        got2 = _drive_chat({})  # 不带该字段
        self.assertEqual(got2, set(), "没传 disabled_tools → 空集（零回归）")

    # ⑦ 源码兜底：两个 specs 函数都必须过这道黑名单（结构变了本门禁提醒同步）
    def test_source_both_specs_filter_disabled(self):
        for fn in (tools.tool_specs_openai, tools.tool_specs_responses):
            src = inspect.getsource(fn)
            self.assertIn("_DISABLED_TOOLS", src, f"{fn.__name__} 必须按 _DISABLED_TOOLS 过滤（关掉的工具不暴露）")

    # ⑧ 全链绊线：TOOLS 总表＝全部内置工具的唯一权威源，插件页那份「能力目录」只是它的手抄副本。
    #    这里把总表钉成一份权威快照：谁在引擎里新增 / 删掉一样工具，本门禁立刻红灯（就在他改动的地方），
    #    并指名要去同步的三处，杜绝「引擎多 / 少了个工具，但插件页对不上、管不了它」的漏网。
    def test_canonical_tools_list_pinned(self):
        # 权威快照（2026-07-13·45 样）。含火山方舟套餐 Harness 两工具：search_pro_dataset（专业数据集）、doubao_search（豆包搜索）；
        #   含火山方舟 3D 生成 make_3d（生图页「3D图」子页，图生3D / 文生3D 出 .glb）；
        #   含 send_file（脚本/其它工具已把文件产在对话工作区磁盘上，只需给文件名即发下载卡——Bug B「下载卡片生成不出来」的根治）。
        # 改了引擎工具集，请同步更新此处与下面两处并复跑全链门禁。
        CANONICAL_TOOLS_2026_07_04 = [
            "add_to_knowledge", "browser", "cancel_knowledge_task", "clarify", "coding_plan", "consult_models",
            "copy_file", "create_scheduled_task", "create_skill", "delete_file", "cutout_batch", "cutout_image", "delegate_task", "deploy_local_model", "doubao_search", "video_comments", "edit_document", "edit_file", "edit_image",
            "fetch_media_task", "find_kp_contacts", "forget", "harvest", "showcase_animation", "showcase_promo", "list_dir", "list_elements", "list_windows", "load_rules",
            "make_3d", "make_document", "make_image", "make_knowledge_base_doc", "make_music", "make_speech",
            "make_video", "manage_todo", "merge_documents", "observe_screen", "operate_computer", "organize_chat_records", "propose_plans",
            "organize_folder_to_knowledge", "organize_materials", "parse_video_link", "probe_media", "read_chat",
            "inspect_document", "read_file", "read_folder", "read_knowledge_entry", "remember", "rig_vehicle", "rpa_analyze_failure", "rpa_generate_flow", "rpa_list_flows", "rpa_run_flow", "rpa_run_status", "run_command", "search_files", "search_knowledge", "search_pro_dataset",  # 2026-09-21 干活中途查知识库两件（kbsearch.py）
            "send_file", "system_checkup", "transform_document", "translate_pdf_keep_layout", "trim_video", "split_document", "update_profile", "web_fetch", "web_search", "write_file",  # 2026-09-27 系统体检（checkuptool.py·只给管理员）
        ]
        live = sorted(tools.TOOLS.keys())
        added = sorted(set(live) - set(CANONICAL_TOOLS_2026_07_04))
        removed = sorted(set(CANONICAL_TOOLS_2026_07_04) - set(live))
        self.assertEqual(
            live, sorted(CANONICAL_TOOLS_2026_07_04),
            "引擎内置工具总表变了（新增 {} / 删除 {}）。改一处先摸全链——请同步这三处，否则插件页会对不上：\n"
            "  1) 本快照 CANONICAL_TOOLS_2026_07_04（engine/tests/test_disabled_tools.py）\n"
            "  2) 插件页能力目录 TOOL_CATALOG（apps/backend/src/tools/catalog.ts）——把新工具归进某个能力单元并标好风险档\n"
            "  3) 后端门禁快照 ENGINE_TOOLS_2026_07_04（apps/backend/test/regression.test.ts）\n"
            "同步后复跑引擎与后端全链门禁再交付。".format(added or "无", removed or "无"),
        )

    # ⑨ 纵深防御·执行层再守一道：被关掉的工具，哪怕模型硬按名字调（提示注入怂恿 / 历史残留 /
    #    某些不严格遵守工具清单的第三方·本地模型抽风），run_tool 执行关口也一律拒——让「关掉」是
    #    **真拦住**而非仅「从给模型的清单里藏起来」。且这道拒绝只针对「被关」的名字：未知名字照旧
    #    走「未知工具」（不误伤、不吞路由），证明执行层这道闸精确、不越界。
    def test_run_tool_refuses_disabled_at_execution(self):
        # make_document 是无 gate、在 TOOLS 里的常在工具：关掉后 run_tool 应在**执行前**就拒绝，
        #   拒绝早于 execute（不落任何文件、side 为空），这样「关掉」在执行层是真拦住。
        tools.set_disabled_tools(["make_document"])
        out, side = tools.run_tool("make_document", {"title": "x", "content": "x"})
        self.assertIn("已被关闭", out, "被关掉的工具在执行层必须被真拦住（不是只从清单里藏起来）")
        # 拒绝回执只带 refused 标记（供 RPA 回放等调用方识别「没真执行」），绝不含 file/files 等副作用件
        self.assertEqual(side, {"refused": True}, "拒绝早于 execute：绝不产出任何文件/副作用（只带 refused 结构标记）")
        # 未知名字仍走「未知工具」——证明这道执行闸只拦「被关的」、不吞其它路由、不误伤
        out2, side2 = tools.run_tool("没有这个工具xyz", {})
        self.assertIn("未知工具", out2, "未知名字照旧报未知工具，执行闸不越界")
        self.assertEqual(side2, {"refused": True})
        # 源码兜底：执行层本体必须按 _DISABLED_TOOLS 设卡（2026-08-22 起 run_tool＝薄包装·旁路观察，
        #   执行判定链在本体 _run_tool_impl——两函数都要验：包装必转调本体、本体必含执行闸）
        src = inspect.getsource(tools._run_tool_impl)
        self.assertIn("_DISABLED_TOOLS", src, "执行层本体必须按 _DISABLED_TOOLS 拒绝被关工具（纵深防御）")
        wrap = inspect.getsource(tools.run_tool)
        self.assertIn("_run_tool_impl(name, arguments)", wrap, "run_tool 包装必须转调执行本体（判定链零改动）")

    # ⑩ 授权门·执行层收口（安全先行·纵深防御）：高危/敏感能力（运行命令·操作电脑·操作浏览器·改删文件·
    #    读本机文件等）默认关，只有本用户/角色被显式授权才对模型暴露。原先「未授权」只是「不放进给模型的
    #    清单」——真执行的关口不校验授权。这里钉死：未授权（_gate_ok 为假）时 run_tool 执行关口也一律拒，
    #    绝不因某些不严格遵守工具清单的第三方·本地模型硬按名字调、或提示注入怂恿就照跑高危动作。
    def test_run_tool_refuses_unauthorized_gated_at_execution(self):
        # read_file 门控 fs_read，setUp 已置 False（未授权）→ run_tool 必须在执行前直接拒、绝不真去读盘。
        self.assertFalse(tools._ALLOW_FS_READ, "前置：读文件能力未授权")
        out, side = tools.run_tool("read_file", {"path": "x.txt"})
        self.assertIn("未开启或未授权", out, "未授权的敏感能力在执行层必须被真拦住（不是只从清单里藏起来）")
        self.assertEqual(side, {"refused": True}, "拒绝早于 execute：绝不产出任何副作用（只带 refused 结构标记）")
        # 授权后同一工具不再被执行闸拦（不误伤已授权能力）：换个绝不存在的路径，读不到是另一回事、
        #   但绝不会再返回「未授权」话术，证明这道闸只拦「未授权」、放行「已授权」。
        tools.set_fs_read(True)
        out2, _ = tools.run_tool("read_file", {"path": "肯定不存在的_owl_xyz.txt"})
        self.assertNotIn("未开启或未授权", out2, "已授权能力绝不被执行闸误拦")
        # 源码兜底：执行层本体必须按 _gate_ok 收口（2026-08-22 起 run_tool＝薄包装·旁路观察，判定链在 _run_tool_impl）
        src = inspect.getsource(tools._run_tool_impl)
        self.assertIn("_gate_ok", src, "执行层本体必须按 _gate_ok 拒未授权的高危/敏感能力（纵深防御）")


if __name__ == "__main__":
    unittest.main()
