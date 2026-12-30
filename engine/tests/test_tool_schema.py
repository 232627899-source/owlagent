# -*- coding: utf-8 -*-
"""工具说明书口径审计（用户 2026-08-03「四件套全面评估」明令·schema/描述 100% 覆盖、零容忍）：
把每个工具 execute 源码里**真读的参数**（args.get / args[...]）与 JSON schema 里**写明的参数**逐个比对——
真读却没写明的（模型看不见的隐形参数，「不知道＝不存在」）必须为零；
「别名宽容」（代码故意认多个名字、主名已写明，让模型猜错名字也能用）登记在 _ALIASES 别名表里、不占 schema 额度。
新增参数先过这道审计：要么写进 schema，要么登记为别名——文档说谎比没文档更糟。"""
import inspect
import re
import unittest

from owlagent_engine import tools

# 别名宽容表（代码故意认多个名字、主名已写进 schema）：每条都要与代码实际读取保持一致（本测试第③条钉死防漂移）
_ALIASES = {
    "browser": {"urlIncludes"},
    "consult_models": {"prompt", "q"},
    "copy_file": {"source", "from", "path", "dest", "destination", "target", "to"},
    "create_scheduled_task": {"afterMinutes"},
    "cutout_batch": {"folder", "path"},
    "delete_file": {"file", "target"},
    "fetch_media_task": {"id"},
    "edit_file": {"line_start", "line_end"},
    "find_kp_contacts": {"company_name", "name"},
    "inspect_document": {"source_path"},
    "forget": {"text"},
    "list_dir": {"recursive"},
    "list_elements": {"title"},
    "make_document": {"markdown", "images", "from_file", "targetWords", "targetPages"},
    "observe_screen": {"title"},
    "read_chat": {"title"},
    "make_knowledge_base_doc": {"dir", "source", "source_dir", "targetWords", "type"},
    "make_speech": {"voice"},
    "manage_todo": {"item", "todo"},
    "delegate_task": {"subtasks", "output_format", "doc_title"},
    "merge_documents": {"files", "folder", "path"},
    "organize_chat_records": {"targetWords"},
    "organize_folder_to_knowledge": {"path", "kbTitle", "targetWords"},
    "organize_materials": {"dest", "folder", "source", "source_dir"},
    "parse_video_link": {"text", "url"},
    "read_file": {"skip_chars", "start"},
    "read_folder": {"survey", "速览"},
    "search_files": {"glob"},
    "send_file": {"file", "filename"},
    "split_document": {"by", "file", "pages", "path", "per"},
    "transform_document": {"from_file", "lang", "task", "text", "targetWords"},
    "translate_pdf_keep_layout": {"from_file", "lang"},
    "video_comments": {"dir", "save_dir", "url"},
}


class TestToolSchemaAudit(unittest.TestCase):
    # ① 核心：真读的参数必须全部写明（模型看不见的隐形参数为零）
    def test_used_params_all_documented_or_aliased(self):
        bad = {}
        for name, spec in sorted(tools.TOOLS.items()):
            fn = spec.get("execute")
            if not fn:
                continue
            try:
                src = inspect.getsource(fn)
            except Exception:  # noqa: BLE001
                continue
            used = set(re.findall(r"""args\.get\(["']([\w-]+)["']""", src))
            used |= set(re.findall(r"""args\["(\w+)"\]""", src))
            documented = set(((spec.get("parameters") or {}).get("properties") or {}).keys())
            invisible = used - documented - _ALIASES.get(name, set())
            if invisible:
                bad[name] = sorted(invisible)
        self.assertEqual(bad, {}, "这些工具真读的参数没写进 schema（模型看不见＝不存在）——请补 schema 或登记别名")

    # ② 每个工具都必须有 description（菜单里不能有无名菜）
    def test_every_tool_has_description(self):
        no_desc = [n for n, s in tools.TOOLS.items() if not (s.get("description") or "").strip()]
        self.assertEqual(no_desc, [], "每个工具都必须有 description")

    # ③ 每个参数都必须有 description（模型看得见名字却看不懂用法＝半个隐形参数·T127 新增参数 100% 覆盖）
    def test_every_param_has_description(self):
        bad = []
        for n, s in sorted(tools.TOOLS.items()):
            for k, v in (((s.get("parameters") or {}).get("properties")) or {}).items():
                if not (isinstance(v, dict) and (v.get("description") or "").strip()):
                    bad.append("%s.%s" % (n, k))
        self.assertEqual(bad, [], "这些工具参数没有描述（新增参数必须 100% 有描述）")

    # ④ T127·remember 的交付偏好接口：category 枚举含 delivery，format/location 两参数齐全且各有枚举与描述
    def test_remember_delivery_schema(self):
        props = tools.TOOLS["remember"]["parameters"]["properties"]
        self.assertIn("delivery", props["category"]["enum"], "category 枚举必须含 delivery")
        self.assertEqual(props["format"]["enum"], ["docx", "pdf", "pptx", "xlsx"])
        self.assertEqual(props["location"]["enum"], ["desktop", "folder", "download"])
        for k in ("format", "location"):
            self.assertTrue(props[k]["description"].strip(), k + " 必须有描述")
        self.assertIn("自动出文件", tools.TOOLS["remember"]["description"], "描述要教模型把撤销关键词写进正文")

    # ⑥ T128·四格式嵌图：写法必须写进**模型看得见**的地方（model-first：模型不知道的能力＝没有这个能力）
    def test_make_document_documents_image_embedding(self):
        d = tools.TOOLS["make_document"]["parameters"]["properties"]["content"]["description"]
        self.assertIn("![", d, "content 描述必须教模型用 ![说明](图的位置) 嵌图")
        # 五条来源缺一不可：缺哪条模型就用不上哪条（第 ⑤ 条「本轮上传的图」沿用 imageroles 已落地的编号/角色口径）
        for kw in ("工作区", "/api/media", "make_image", "上传"):
            self.assertIn(kw, d, "五种「图的位置」来源必须写全，缺一模型就用不上：" + kw)

    # ⑤ 别名表自己也要防漂移：登记为别名的，代码里必须真的在读它
    def test_alias_table_entries_are_real(self):
        for name, aliases in _ALIASES.items():
            spec = tools.TOOLS.get(name)
            self.assertIsNotNone(spec, f"别名表里的工具 {name} 不存在了")
            src = inspect.getsource(spec["execute"])
            if getattr(spec["execute"], "_body", None):  # 套了一层壳的（如 read_file 的 length）：连本体一起看
                src += inspect.getsource(spec["execute"]._body)
            for a in aliases:
                self.assertIn(a, src, f"{name} 的别名 {a} 代码里已不读（请从别名表移除）")


class TestFetchMediaTaskKit(unittest.TestCase):
    """T173·回执四件套（工具 schema / 提示词 / 回执话术 / 清单台账）：
    「成品已生成但没下载回来」时，用户说「取回」必须能真取回——模型不知道的能力等于不存在，
    所以这一族的每一件都得钉住：schema 在册、门槛对、提示词教过、且**明说不重新生成**。"""

    def test_registered_with_right_gate_and_params(self):
        spec = tools.TOOLS.get("fetch_media_task")
        self.assertIsNotNone(spec, "取回工具必须在册")
        self.assertEqual(spec["gated"], "media_fetch", "配了能凭任务号取回的服务商才暴露（2026-09-25 自检 F-05）")
        props = spec["parameters"]["properties"]
        self.assertIn("task_id", props)
        self.assertIn("kind", props)
        self.assertEqual(spec["parameters"]["required"], ["task_id"])
        self.assertIn("绝不重新生成", spec["description"], "说明书必须明说它不重做（否则模型会顺手重生成、重复花钱）")

    def test_gate_opens_with_any_media_model(self):
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._IMAGE_GEN = tools._VIDEO_GEN = tools._SPEECH_GEN = tools._MUSIC_GEN = None
        self.assertFalse(tools._gate_ok(tools.TOOLS["fetch_media_task"]), "一个媒体模型都没配就不该暴露")
        tools._IMAGE_GEN = {"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "x"}
        self.assertFalse(tools._gate_ok(tools.TOOLS["fetch_media_task"]), "配的全是没有取回通道的服务商 → 不暴露（挂着只会白调·F-05）")
        tools._MUSIC_GEN = {"baseURL": "https://api.lk666.ai/v1", "model": "m"}
        self.assertTrue(tools._gate_ok(tools.TOOLS["fetch_media_task"]), "有一路是能取回的服务商就该暴露（成品哪一路生成的都可能要取回）")

    def test_counts_as_a_real_action_not_idle_probing(self):
        self.assertIn("fetch_media_task", tools._MUTATE_TOOLS, "取回真出成品真落 assets，算「动手」")

    def test_prompt_teaches_model_to_use_it(self):
        from owlagent_engine import prompt as prompt_mod
        src = prompt_mod.SYSTEM_PROMPT if isinstance(getattr(prompt_mod, "SYSTEM_PROMPT", None), str) else ""
        if not src:
            import inspect as _i
            src = _i.getsource(prompt_mod)
        self.assertIn("fetch_media_task", src, "提示词里必须教过它（不然模型只会重新生成一遍）")
        self.assertIn("任务号", src)

    def test_no_media_model_configured_says_so_honestly(self):
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._IMAGE_GEN = tools._VIDEO_GEN = tools._SPEECH_GEN = tools._MUSIC_GEN = None
        out = tools.tool_fetch_media_task({"task_id": "T-1"})
        self.assertIsInstance(out, str)
        self.assertIn("没配", out)

    def test_missing_task_id_asks_for_it(self):
        out = tools.tool_fetch_media_task({})
        self.assertIn("任务号", out)

    def test_non_lingke_provider_told_honestly_no_retake_channel(self):
        """没有取回通道的服务商：如实说「取不回、任务号只能去它后台自查」，绝不假装取回。"""
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._IMAGE_GEN = {"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "x"}
        tools._VIDEO_GEN = tools._SPEECH_GEN = tools._MUSIC_GEN = None
        out = tools.tool_fetch_media_task({"task_id": "T-1", "kind": "image"})
        self.assertIsInstance(out, str)
        self.assertIn("没有", out)
        self.assertIn("任务号", out)

    def test_unknown_task_id_says_so_not_a_generation_error(self):
        """2026-09-25 自检 F-05：编造 / 抄错的任务号——服务商答「查不到」，就如实说查不到这个任务号，
        别套「这次没画成、去检查生图配置」这类生成口径。"""
        from owlagent_engine import lingke
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._IMAGE_GEN = {"baseURL": "https://api.lk666.ai/v1", "apiKey": "K", "model": "img"}
        tools._VIDEO_GEN = tools._SPEECH_GEN = tools._MUSIC_GEN = None

        def _fake(base, key, tid, kind=""):
            raise RuntimeError("查不到任务号 %s——可能号抄错了，或者它属于别的服务商 / 别的账号。" % tid)

        real = lingke.fetch_result_by_task
        lingke.fetch_result_by_task = _fake
        try:
            out = tools.tool_fetch_media_task({"task_id": "FAKE-123", "kind": "image"})
        finally:
            lingke.fetch_result_by_task = real
        self.assertIn("查不到任务号 FAKE-123", out)
        self.assertNotIn("没画成", out, "不是生成失败，别说成没画成")
        self.assertNotIn("检查", out, "不是配置问题，别指去检查生图配置")

    def test_no_retake_channel_reply_presumes_no_earlier_error(self):
        """没有取回通道时的回复不预设上下文（原话「点开上一条报错里给的下载地址」——这一轮可能根本没有那条报错）。"""
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._IMAGE_GEN = {"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "x"}
        tools._VIDEO_GEN = tools._SPEECH_GEN = tools._MUSIC_GEN = None
        out = tools.tool_fetch_media_task({"task_id": "T-1", "kind": "image"})
        self.assertNotIn("上一条报错", out)
        self.assertIn("若给过下载地址", out)

    def test_fetches_and_returns_file_card(self):
        from owlagent_engine import lingke
        old = (tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN)

        def _restore():
            tools._IMAGE_GEN, tools._VIDEO_GEN, tools._SPEECH_GEN, tools._MUSIC_GEN = old

        self.addCleanup(_restore)
        tools._SPEECH_GEN = {"baseURL": "https://api.lk666.ai/v1", "apiKey": "K", "model": "doubao-tts-2.0"}
        tools._IMAGE_GEN = tools._VIDEO_GEN = tools._MUSIC_GEN = None
        got = {}

        def _fake(base, key, tid, kind=""):
            got["tid"] = tid
            return {"b64": "QUJD", "mime": "audio/mpeg", "ext": "mp3"}

        real = lingke.fetch_result_by_task
        lingke.fetch_result_by_task = _fake
        try:
            out = tools.tool_fetch_media_task({"task_id": "T-9", "kind": "speech"})
        finally:
            lingke.fetch_result_by_task = real
        self.assertEqual(got["tid"], "T-9")
        self.assertIsInstance(out, dict)
        self.assertEqual(out["side"]["file"]["b64"], "QUJD")
        self.assertIn("没有重新生成", out["text"], "回执要明说没重做、没多花钱")


if __name__ == "__main__":
    unittest.main()
