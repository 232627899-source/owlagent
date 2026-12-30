# -*- coding: utf-8 -*-
"""门禁：智能录屏创作系统 Studio 子命令的 CLI 接缝与流式契约。

studio.py 里已把 C1–C8 的**纯算法**沉淀好并单测（test_studio 46 条）；本文件只钉「CLI 编排薄层」：
后端会 spawn 这些子命令、从 stdin 喂 JSON、按 JSONL 边收边汇报。这里用注入式假模型/假生图
（绝不连网），钉死——

  · studio-cover（C1 封面）：装配品牌 → 复用 generate_image → 出一条 image 事件 + done；缺 model/title 友好 error。
  · studio-poster（C8 背景海报）：同上，且如实吐一条「中央耐脏、供覆盖」的设计说明 status（绝不谎称已做像素校验）。
  · studio-subtitle（C2 字幕）：给带时间的 segments → 出 cues + SRT + VTT + 诚实时间轴说明；
      只给录音 audioB64 → 复用火山识别出**整段文字**，但如实说明「无逐句时间轴」、cues 留空（绝不编造时间）。
  · studio-analyze（C3 前置/多模态对齐）：给 durationMs → 回抽帧计划（引擎抓不到帧、诚实让客户端去抽）；
      给 frames → 逐帧识图 + 语音对齐成多模态对齐表；无识图模型时降级只按语音对齐并如实注明。
  · studio-edit（C3 智能剪辑）：把对齐上下文 + EDL Schema 喂对话模型 → 解析 + 安全校验 EDL；
      模型产出不合法/没配模型 → 降级到「光标空闲段自动剪辑」（idle_auto_edl），没遥测则如实回不合格，绝不编造。

范围（用户 2026-07-14 明令）：录屏采集、自动剪辑全部在 OwlAgent 系统里做，不外包客户端；本层只做引擎侧 AI 编排，能力未成的仍如实标注。
"""
import argparse
import contextlib
import io
import json
import sys
import unittest

from owlagent_engine import cli
from owlagent_engine import digest as _digest
from owlagent_engine import studio


def _run(cmd_func, req):
    """假 stdin 喂请求、捕获 stdout，调子命令处理函数，返回逐行解析出的事件列表。"""
    buf = io.StringIO()
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    try:
        with contextlib.redirect_stdout(buf):
            cmd_func(argparse.Namespace())
    finally:
        sys.stdin = old_stdin
    return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]


# 一张假图（后端只认 b64/mime，内容随意）——生图被打桩返回它。
_FAKE_IMG = [{"b64": "aVZCT1J3MEtHZ29B", "mime": "image/png"}]


class TestStudioCoverPoster(unittest.TestCase):
    def _patch_gen(self, images=None, exc=None):
        captured = {}

        def fake_generate(base_url, api_key, model, prompt, size, user_params=None):
            captured["base_url"] = base_url
            captured["model"] = model
            captured["prompt"] = prompt
            captured["size"] = size
            if exc is not None:
                raise exc
            return images if images is not None else _FAKE_IMG

        return fake_generate, captured

    def test_cover_happy(self):
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_cover, {
                "baseURL": "http://example.invalid/v1", "model": "img-x",
                "title": "五分钟看懂 OwlAgent", "summary": "产品能力速览", "frameDesc": "登录后的工作台",
            })
        finally:
            cli.generate_image = old
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        imgs = [e for e in events if e.get("type") == "image"]
        self.assertEqual(len(imgs), 1, "应恰有一条 image 事件")
        self.assertEqual(imgs[0]["images"], _FAKE_IMG)
        # 封面尺寸走 studio.COVER_SIZE（默认横屏）；提示词带标题与品牌规范
        self.assertEqual(cap["size"], studio.COVER_SIZE["16:9"])
        self.assertIn("五分钟看懂 OwlAgent", cap["prompt"])
        self.assertIn("品牌", cap["prompt"])

    def test_cover_portrait_size(self):
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_cover, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "标题", "aspect": "9:16",
            })
        finally:
            cli.generate_image = old
        self.assertEqual(cap["size"], studio.COVER_SIZE["9:16"])

    def test_cover_missing_model_is_friendly_error(self):
        events = _run(cli.cmd_studio_cover, {"title": "标题"})  # 无 baseURL/model
        self.assertEqual(events[0]["type"], "error")
        self.assertFalse(any(e.get("type") == "image" for e in events))

    def test_cover_missing_title_is_friendly_error(self):
        events = _run(cli.cmd_studio_cover, {"baseURL": "http://x/v1", "model": "img-x"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("标题", events[0]["error"])

    def test_cover_gen_failure_is_reported(self):
        fake, _ = self._patch_gen(exc=RuntimeError("配额用尽"))
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_cover, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "标题"})
        finally:
            cli.generate_image = old
        self.assertEqual(events[-1]["type"] if events[-1].get("type") == "error" else events[0]["type"], "error")
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "image" for e in events), "生图失败绝不冒出 image 事件")

    def test_cover_with_context_and_chat_provider_refines_brief(self):
        # 剪辑器智能封面（用户 2026-07-20「再参考知识库/记忆」）：给了账号要点 context + 当前对话模型 chatProvider 时，
        #   先用对话模型通读全部字幕+要点凝练主标题并提炼创意方向，再融进生图提示词（与智能海报同一路）。
        fake, cap = self._patch_gen()
        seen = {}

        def fake_complete(provider, system, user, timeout=150):
            seen["system"] = system
            seen["user"] = user
            return "标题：三分钟看懂新品\n创意方向：深蓝科技质感·光束聚焦产品轮廓"

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            events = _run(cli.cmd_studio_cover, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "开头一小段",
                "summary": "第一句 第二句 第三句", "context": "账号要点：做智能硬件",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._complete = old_gen, old_complete
        self.assertEqual(seen["system"], studio.COVER_BRIEF_SYSTEM)
        self.assertIn("第一句 第二句 第三句", seen["user"], "提炼步要把完整字幕/讲解喂给对话模型")
        self.assertIn("账号要点：做智能硬件", seen["user"], "提炼步要带上账号知识库/记忆要点")
        self.assertIn("三分钟看懂新品", cap["prompt"], "对话模型凝练的主标题要用作封面标题")
        self.assertIn("深蓝科技质感", cap["prompt"], "创意方向要融进生图提示词")
        imgs = [e for e in events if e.get("type") == "image"]
        self.assertEqual(imgs[0].get("title"), "三分钟看懂新品", "image 事件把凝练主标题一并带回（与海报同口径）")

    def test_cover_context_without_chat_provider_falls_back_to_raw_context(self):
        # 没配对话模型（chatProvider 缺失）：退回直接截取账号要点本身作为创意方向，绝不挡住出图、绝不调用对话模型。
        fake, cap = self._patch_gen()

        def fake_complete(*a, **k):
            raise AssertionError("没配对话模型绝不该走提炼")

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            _run(cli.cmd_studio_cover, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "标题", "summary": "一些字幕",
                "context": "账号要点：做智能硬件、品牌色深蓝",
            })
        finally:
            cli.generate_image, _digest._complete = old_gen, old_complete
        self.assertIn("账号要点：做智能硬件", cap["prompt"])

    def test_cover_brief_failure_never_blocks_image(self):
        # 提炼步抛错（限流/断网）：退回截取账号要点、照常出图（绝不因 AI 总结失败挡住封面）。
        fake, cap = self._patch_gen()

        def boom(*a, **k):
            raise RuntimeError("对话模型限流")

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = boom
        try:
            events = _run(cli.cmd_studio_cover, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "标题", "summary": "一些字幕",
                "context": "账号要点XYZ",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._complete = old_gen, old_complete
        self.assertTrue(any(e.get("type") == "image" for e in events), "提炼失败也要照常出封面")
        self.assertIn("账号要点XYZ", cap["prompt"])

    def test_poster_happy_with_center_note(self):
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "发布会主视觉", "summary": "年度旗舰"})
        finally:
            cli.generate_image = old
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        self.assertEqual(len([e for e in events if e.get("type") == "image"]), 1)
        self.assertEqual(cap["size"], studio.POSTER_SIZE["16:9"], "海报尺寸走 studio.POSTER_SIZE")
        # 如实吐「中央耐脏、供覆盖」的设计说明（诚实：这是设计意图而非像素校验结论）
        notes = [e.get("text", "") for e in events if e.get("type") == "status"]
        self.assertTrue(any("耐脏" in n or "中央" in n for n in notes),
                        "海报应吐一条『中央耐脏·供覆盖』的设计说明 status")

    def test_poster_custom_prompt_forwarded_into_gen(self):
        # 用户：按钮下方自填提示词「完全按它自定义背景海报」——cmd_studio_poster 必须把 custom 透传进生图提示词。
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "custom": "暖橙极简、左上留大标题、右下角猫头鹰剪影"})
        finally:
            cli.generate_image = old
        self.assertIn("暖橙极简、左上留大标题、右下角猫头鹰剪影", cap["prompt"],
                      "自定义提示词必须原样透传进生图提示词")
        self.assertIn("最高优先", cap["prompt"], "自定义提示词要被标为最高优先")

    def test_poster_no_custom_prompt_has_no_user_clause(self):
        # 不填自定义提示词时，生图提示词不含「用户明确要求」这段（零回归·老路径原样）。
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_poster, {"baseURL": "http://x/v1", "model": "img-x", "title": "主题"})
        finally:
            cli.generate_image = old
        self.assertNotIn("用户明确要求", cap["prompt"])

    def test_poster_account_ref_synthesized_via_chat_model(self):
        # 用户 2026-07-17「像对话窗口一样参考知识库/记忆/技能」：给了账号要点 context + 当前对话模型 chatProvider 时，
        #   用对话模型（POSTER_BRIEF_SYSTEM）把要点提炼成"画面创意方向"，融进生图提示词。
        fake, cap = self._patch_gen()
        called = {}

        def fake_complete(provider, system, user, timeout=150):
            called["provider"] = provider
            called["system"] = system
            called["user"] = user
            return "深蓝科技底色·四角电路光纹·暖橙点睛"

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "context": "本账号主打企业级 SaaS，客户是中大型制造业",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image = old_gen
            _digest._complete = old_complete
        self.assertEqual(called.get("system"), studio.POSTER_BRIEF_SYSTEM, "提炼创意方向须用 POSTER_BRIEF_SYSTEM 系统提示")
        self.assertIn("企业级 SaaS", called.get("user", ""), "提炼时须把账号要点交给对话模型")
        self.assertIn("深蓝科技底色·四角电路光纹·暖橙点睛", cap["prompt"], "提炼出的创意方向须融进生图提示词")
        self.assertIn("结合本账号资料的创意方向", cap["prompt"])

    def test_poster_ai_title_returned_with_image(self):
        # 用户 2026-07-17：标题由 AI 通读全片总结——真正印到海报上的主标题须随 image 事件一并带回，
        #   供前端把这个干净的标题文字显给用户看（生图模型画中文字偶尔糊，用户光看海报图未必认得清 AI 到底总结出了什么）。
        fake, cap = self._patch_gen()

        def fake_complete(provider, system, user, timeout=150):
            return "标题：三步搞定私域增长\n创意方向：深蓝科技底色·暖橙点睛"

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "大家好今天",  # 前端传来的开头一小段
                "summary": "完整讲解全文……", "context": "本账号主打私域运营",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image = old_gen
            _digest._complete = old_complete
        imgs = [e for e in events if e.get("type") == "image"]
        self.assertEqual(len(imgs), 1, "应恰有一条 image 事件")
        self.assertEqual(imgs[0].get("title"), "三步搞定私域增长",
                         "image 事件须带回 AI 通读全片凝练的主标题（不是前端传来的开头一小段）")
        self.assertIn("三步搞定私域增长", cap["prompt"], "这个 AI 标题同时也进了生图提示词（与既有行为一致）")

    def test_poster_title_falls_back_to_input_when_no_ai(self):
        # 没配对话模型 / 没有可供总结的东西时：image 事件带回的标题退回前端传来的开头一小段
        #   （前端据此判断与自己传的相同→不再重复显示，零回归）。
        fake, _cap = self._patch_gen()
        old_gen = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "开头一小段"})  # 无 context/summary/chatProvider → 不走 AI 总结
        finally:
            cli.generate_image = old_gen
        imgs = [e for e in events if e.get("type") == "image"]
        self.assertEqual(len(imgs), 1)
        self.assertEqual(imgs[0].get("title"), "开头一小段",
                         "没走 AI 总结时 image 事件的标题退回前端传来的原标题（零回归）")

    def test_poster_account_ref_fallback_when_no_chat_model(self):
        # 没配对话模型（chatProvider 缺失）：退回直接截取账号要点本身作为创意方向，绝不因此挡住出图，且不调用对话模型。
        fake, cap = self._patch_gen()
        called = {"n": 0}

        def fake_complete(*a, **k):
            called["n"] += 1
            return "不该被调用"

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "context": "本账号主打企业级 SaaS，客户是中大型制造业",
            })
        finally:
            cli.generate_image = old_gen
            _digest._complete = old_complete
        self.assertEqual(called["n"], 0, "没配对话模型时绝不调用对话模型")
        self.assertIn("企业级 SaaS", cap["prompt"], "退回直接把账号要点当创意方向融进提示词")
        self.assertIn("结合本账号资料的创意方向", cap["prompt"])

    def test_poster_account_ref_fallback_when_synthesis_raises(self):
        # 提炼失败（对话模型抛错）：退回截取账号要点本身，绝不因此挡住出图（出图照常）。
        fake, cap = self._patch_gen()

        def boom(*a, **k):
            raise RuntimeError("chat model down")

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = boom
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "context": "本账号主打企业级 SaaS",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image = old_gen
            _digest._complete = old_complete
        self.assertIn("企业级 SaaS", cap["prompt"], "提炼失败也要退回把账号要点当创意方向")
        self.assertTrue(any(e.get("type") == "image" for e in events), "提炼失败绝不挡住出图")

    def test_poster_account_ref_fallback_truncates_to_600(self):
        # 退回路径把账号要点截到 600 字，防超长要点撑爆提示词。
        fake, cap = self._patch_gen()
        ctx = "账号要点开头" + ("填" * 800) + "结尾唯一标记TAIL"
        old_gen = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题", "context": ctx})
        finally:
            cli.generate_image = old_gen
        self.assertIn("账号要点开头", cap["prompt"])
        self.assertNotIn("结尾唯一标记TAIL", cap["prompt"], "超长账号要点应被截断（≤600 字）")

    def test_poster_no_context_no_account_ref(self):
        # 没给账号要点（context 空）：生图提示词不含「结合本账号资料的创意方向」，也不调用对话模型（零回归）。
        fake, cap = self._patch_gen()
        called = {"n": 0}

        def fake_complete(*a, **k):
            called["n"] += 1
            return "x"

        old_gen, old_complete = cli.generate_image, _digest._complete
        cli.generate_image = fake
        _digest._complete = fake_complete
        try:
            _run(cli.cmd_studio_poster, {"baseURL": "http://x/v1", "model": "img-x", "title": "主题"})
        finally:
            cli.generate_image = old_gen
            _digest._complete = old_complete
        self.assertEqual(called["n"], 0, "没账号要点时绝不调用对话模型")
        self.assertNotIn("结合本账号资料的创意方向", cap["prompt"])

    def test_poster_frame_image_uses_vision_channel(self):
        # 用户 2026-07-17「就像在对话窗口发一句话 + 一张预览截图让 AI 做背景图」：带了截图 frameImage（data URL）+ 账号要点 + 对话模型时，
        #   走**看图通道**（_vision_complete）让对话模型真"看着这张截图"定创意方向——绝不走纯文字通道（_complete）。
        fake, cap = self._patch_gen()
        vseen = {}
        complete_n = {"n": 0}

        def fake_vision(provider, system, user, image_data_urls, timeout=180):
            vseen["system"] = system
            vseen["user"] = user
            vseen["images"] = image_data_urls
            return "暖色科技风·四角光效·中央留白"

        def fake_complete(*a, **k):
            complete_n["n"] += 1
            return "不该走纯文字通道"

        old_gen, old_vision, old_complete = cli.generate_image, _digest._vision_complete, _digest._complete
        cli.generate_image = fake
        _digest._vision_complete = fake_vision
        _digest._complete = fake_complete
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "context": "本账号主打企业级 SaaS，客户是中大型制造业",
                "frameImage": "data:image/jpeg;base64,AAAA",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._vision_complete, _digest._complete = old_gen, old_vision, old_complete
        self.assertEqual(complete_n["n"], 0, "有截图时绝不走纯文字通道（必须走看图通道）")
        self.assertEqual(vseen.get("system"), studio.POSTER_BRIEF_SYSTEM, "看图提炼须用 POSTER_BRIEF_SYSTEM 系统提示")
        self.assertEqual(vseen.get("images"), ["data:image/jpeg;base64,AAAA"], "须把这张截图交给看图通道")
        self.assertIn("企业级 SaaS", vseen.get("user", ""), "看图提炼时须一并把账号要点交给对话模型")
        self.assertIn("暖色科技风·四角光效", cap["prompt"], "看图提炼出的创意方向须融进生图提示词")
        self.assertIn("结合本账号资料的创意方向", cap["prompt"])
        self.assertTrue(any(e.get("type") == "image" for e in events))

    def test_poster_frame_image_alone_triggers_vision(self):
        # 只有截图、没账号要点（context 空）也要走看图通道——「像对话窗口只发一张截图 + 一句话」那样，截图本身就能定创意方向。
        fake, cap = self._patch_gen()
        vseen = {}

        def fake_vision(provider, system, user, image_data_urls, timeout=180):
            vseen["images"] = image_data_urls
            return "极简留白·四角描金"

        old_gen, old_vision = cli.generate_image, _digest._vision_complete
        cli.generate_image = fake
        _digest._vision_complete = fake_vision
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "frameImage": "data:image/png;base64,BBBB",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._vision_complete = old_gen, old_vision
        self.assertEqual(vseen.get("images"), ["data:image/png;base64,BBBB"], "只有截图也要交给看图通道")
        self.assertIn("极简留白·四角描金", cap["prompt"], "只凭截图提炼出的创意方向也要融进提示词")
        self.assertTrue(any(e.get("type") == "image" for e in events))

    def test_poster_non_dataurl_frame_ignored(self):
        # 传来的 frameImage 不是 data URL（如 http 链接）：绝不当作截图喂看图通道（也不触发纯文字通道）——出图照常。
        fake, cap = self._patch_gen()
        vn, cn = {"n": 0}, {"n": 0}

        def fake_vision(*a, **k):
            vn["n"] += 1
            return "x"

        def fake_complete(*a, **k):
            cn["n"] += 1
            return "x"

        old_gen, old_vision, old_complete = cli.generate_image, _digest._vision_complete, _digest._complete
        cli.generate_image = fake
        _digest._vision_complete = fake_vision
        _digest._complete = fake_complete
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "frameImage": "http://example.invalid/frame.jpg",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._vision_complete, _digest._complete = old_gen, old_vision, old_complete
        self.assertEqual(vn["n"], 0, "非 data URL 的截图绝不喂看图通道")
        self.assertEqual(cn["n"], 0, "没账号要点、截图又非法时也不触发纯文字通道")
        self.assertTrue(any(e.get("type") == "image" for e in events), "出图照常，不因非法截图挡住")

    def test_poster_frame_image_vision_failure_still_outputs(self):
        # 看图通道抛错（网络/模型故障）：绝不因这一步挡住出图；没账号要点时退回空创意方向（提示词不含「结合本账号资料的创意方向」）。
        fake, cap = self._patch_gen()

        def boom(*a, **k):
            raise RuntimeError("vision model down")

        old_gen, old_vision = cli.generate_image, _digest._vision_complete
        cli.generate_image = fake
        _digest._vision_complete = boom
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "frameImage": "data:image/jpeg;base64,CCCC",
                "chatProvider": {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "chat-x"},
            })
        finally:
            cli.generate_image, _digest._vision_complete = old_gen, old_vision
        self.assertTrue(any(e.get("type") == "image" for e in events), "看图提炼失败绝不挡住出图")
        self.assertNotIn("结合本账号资料的创意方向", cap["prompt"], "没账号要点、看图又失败时不硬凑创意方向")

    def test_poster_frame_image_no_chat_model_no_vision(self):
        # 有截图但没配对话模型（chatProvider 缺失）：无从看图，绝不调用看图通道；没账号要点时诚实不硬凑创意方向——出图照常。
        fake, cap = self._patch_gen()
        vn = {"n": 0}

        def fake_vision(*a, **k):
            vn["n"] += 1
            return "x"

        old_gen, old_vision = cli.generate_image, _digest._vision_complete
        cli.generate_image = fake
        _digest._vision_complete = fake_vision
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题",
                "frameImage": "data:image/jpeg;base64,DDDD",
            })
        finally:
            cli.generate_image, _digest._vision_complete = old_gen, old_vision
        self.assertEqual(vn["n"], 0, "没配对话模型时绝不调用看图通道")
        self.assertNotIn("结合本账号资料的创意方向", cap["prompt"])
        self.assertTrue(any(e.get("type") == "image" for e in events))

    def test_poster_does_not_bake_logo(self):
        # 用户 2026-07-17：智能海报的 LOGO 不烧进背景图（brand_logo=False）——LOGO 改由前端当可移动可缩放的画中画单独叠上。
        #   来源水印与 LOGO 相互独立：海报仍照常贴水印（brand_watermark 默认 True）。钉死这个接缝（单一真相源）。
        captured = {}
        real = cli._studio_make_image

        def spy(req, prompt, size, *, brand_logo=True, brand_watermark=True):
            captured["brand_logo"] = brand_logo
            captured["brand_watermark"] = brand_watermark
            return _FAKE_IMG, None

        cli._studio_make_image = spy
        try:
            events = _run(cli.cmd_studio_poster, {
                "baseURL": "http://x/v1", "model": "img-x", "title": "主题"})
        finally:
            cli._studio_make_image = real
        self.assertEqual(captured.get("brand_logo"), False, "智能海报绝不把 LOGO 烧进背景图（brand_logo 必须为 False）")
        self.assertEqual(captured.get("brand_watermark"), True, "海报水印与 LOGO 独立·仍照常贴（brand_watermark 保持 True）")
        self.assertTrue(any(e.get("type") == "image" for e in events))

    def test_cover_still_bakes_logo(self):
        # 零回归：封面仍把 LOGO 烧进设计（brand_logo=True·封面本身就是品牌物料）——只有海报解耦、封面不受影响。
        captured = {}
        real = cli._studio_make_image

        def spy(req, prompt, size, *, brand_logo=True, brand_watermark=True):
            captured["brand_logo"] = brand_logo
            return _FAKE_IMG, None

        cli._studio_make_image = spy
        try:
            _run(cli.cmd_studio_cover, {"baseURL": "http://x/v1", "model": "img-x", "title": "主题"})
        finally:
            cli._studio_make_image = real
        self.assertEqual(captured.get("brand_logo"), True, "封面仍把 LOGO 烧进设计（brand_logo 保持 True·零回归）")

    def test_studio_make_image_watermark_decoupled_from_logo(self):
        # 直接验 _studio_make_image 的内部闸（不经 CLI）：配了品牌 LOGO + 来源水印后——
        #   brand_logo=False（海报口径）→ 只贴水印、绝不贴 LOGO；brand_logo=True（封面口径·默认）→ 两者都贴（零回归）；
        #   brand_watermark=False（配图口径）→ 连水印也不贴。防止有人日后把 LOGO 与水印重新耦死（用户明令两者相互独立）。
        import base64 as _b64
        from owlagent_engine import brandstyle as _bs
        from owlagent_engine import tools as _t
        logo_n = {"n": 0}
        wm_n = {"n": 0}
        real_logo, real_wm, real_gen = _t._composite_logo_b64, _t._composite_watermark_b64, cli.generate_image

        def spy_logo(b, logo):
            logo_n["n"] += 1
            return b  # 原样返回（不真跑 PIL）·只数调用次数

        def spy_wm(b, wm):
            wm_n["n"] += 1
            return b

        _t._composite_logo_b64 = spy_logo
        _t._composite_watermark_b64 = spy_wm
        cli.generate_image = lambda *a, **k: [{"b64": "QUJD", "mime": "image/png"}]
        _bs.set_brand_style({
            "enabled": True,
            "logoB64": _b64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 90).decode("ascii"),  # >64 字节→has_logo() 为真
            "sourceWatermark": {"enabled": True, "text": "AI 生成", "position": "tl", "opacity": 0.18},
        })
        try:
            self.assertTrue(_bs.has_logo())
            logo_n["n"] = wm_n["n"] = 0
            _imgs, err = cli._studio_make_image({"baseURL": "http://x/v1", "model": "m"}, "p", "1920x1080", brand_logo=False)
            self.assertIsNone(err)
            self.assertEqual(logo_n["n"], 0, "海报 brand_logo=False 时绝不贴 LOGO")
            self.assertEqual(wm_n["n"], 1, "海报水印与 LOGO 独立·仍照常贴")

            logo_n["n"] = wm_n["n"] = 0
            _imgs2, err2 = cli._studio_make_image({"baseURL": "http://x/v1", "model": "m"}, "p", "1280x720")  # 默认 brand_logo=True
            self.assertIsNone(err2)
            self.assertEqual(logo_n["n"], 1, "封面 brand_logo=True 仍贴 LOGO（零回归）")
            self.assertEqual(wm_n["n"], 1, "封面 brand_logo=True 仍贴水印")

            logo_n["n"] = wm_n["n"] = 0
            cli._studio_make_image({"baseURL": "http://x/v1", "model": "m"}, "p", "1280x720", brand_logo=False, brand_watermark=False)
            self.assertEqual(logo_n["n"], 0)
            self.assertEqual(wm_n["n"], 0, "brand_watermark=False 时连水印也不贴（配图口径）")
        finally:
            _t._composite_logo_b64, _t._composite_watermark_b64, cli.generate_image = real_logo, real_wm, real_gen
            _bs.set_brand_style(None)

    def test_registered_cover_poster(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-cover"]).func, cli.cmd_studio_cover)
        self.assertIs(parser.parse_args(["studio-poster"]).func, cli.cmd_studio_poster)


class TestStudioIllustrate(unittest.TestCase):
    """字幕一键配图 CLI：据一句字幕的意思生成一张可当视频画面用的配图。
    与封面/海报不同——配图是「画面内容」不是品牌物料：提示词不含品牌 VI、画面内不出现文字，
    且出图后不贴 LOGO/来源水印（brand_logo=False）。缺 model/text 友好 error，生图失败绝不冒 image。"""

    def _patch_gen(self, images=None, exc=None):
        captured = {}

        def fake_generate(base_url, api_key, model, prompt, size, user_params=None):
            captured["base_url"] = base_url
            captured["model"] = model
            captured["prompt"] = prompt
            captured["size"] = size
            if exc is not None:
                raise exc
            return images if images is not None else _FAKE_IMG

        return fake_generate, captured

    def test_clip_brief_respects_all_caption_and_style(self):
        from unittest.mock import patch
        for model, style in [("sdxs-512", "bright windows"), ("vendor/sdxl-turbo", "vector illustration")]:
            text = "Original caption. " * 20 + "结尾 105 mm"
            fake, cap = self._patch_gen()
            with patch.object(cli, "generate_image", fake):
                events = _run(cli.cmd_studio_illustrate, {
                    "baseURL": "http://x/v1", "model": model, "text": text, "extra": style, "aspect": "9:16",
                })
            self.assertEqual(events[-1]["type"], "done")
            self.assertEqual(cap["size"], studio.size_for_aspect("9:16"))
            prompt = cap["prompt"]
            self.assertTrue(prompt.startswith(text + ", " + style))
            self.assertIn("text free", prompt)
            self.assertLess(len(prompt) - len(text) - len(style), 100)
            self.assertEqual("cinematic photo" in prompt, style == "bright windows")

    def test_illustrate_happy(self):
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x",
                "text": "清晨的海边，渔船缓缓归港",
            })
        finally:
            cli.generate_image = old
        types = [e.get("type") for e in events]
        self.assertEqual(types[-1], "done")
        imgs = [e for e in events if e.get("type") == "image"]
        self.assertEqual(len(imgs), 1, "应恰有一条 image 事件")
        self.assertEqual(imgs[0]["images"], _FAKE_IMG)
        self.assertEqual(cap["size"], studio.COVER_SIZE["16:9"], "配图尺寸复用封面档（横屏 1280x720）")
        self.assertIn("清晨的海边", cap["prompt"], "提示词应带这句字幕文本")
        self.assertIn("不要出现任何文字", cap["prompt"], "配图画面里不能出现文字/字幕（字幕由播放器叠加）")
        self.assertNotIn("品牌规范", cap["prompt"], "配图是画面内容·不强加品牌 VI（否则每张都被染成品牌色）")

    def test_illustrate_portrait_size(self):
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x", "text": "夜空下的城市", "aspect": "9:16"})
        finally:
            cli.generate_image = old
        self.assertEqual(cap["size"], studio.COVER_SIZE["9:16"])

    def test_illustrate_square_and_custom_aspect(self):
        # 用户 2026-07-18：配图比例放开到 1:1 与自定义 W:H——尺寸按比例现算、提示词说对朝向。
        for aspect, want_size, want_word in (
            ("1:1", "1280x1280", "方形"),
            ("7:3", "1280x548", "横屏"),   # 自定义横向
            ("3:7", "548x1280", "竖屏"),   # 自定义纵向
        ):
            fake, cap = self._patch_gen()
            old = cli.generate_image
            cli.generate_image = fake
            try:
                _run(cli.cmd_studio_illustrate, {
                    "baseURL": "http://x/v1", "model": "img-x", "text": "内容", "aspect": aspect})
            finally:
                cli.generate_image = old
            self.assertEqual(cap["size"], want_size, f"{aspect} 配图尺寸应按比例现算")
            self.assertIn(want_word, cap["prompt"], f"{aspect} 提示词应说对朝向")

    def test_illustrate_bad_aspect_falls_back_landscape(self):
        # 脏比例（含 0/乱码）绝不塞给模型：回退横屏 16:9（与既有默认一致）。
        fake, cap = self._patch_gen()
        old = cli.generate_image
        cli.generate_image = fake
        try:
            _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x", "text": "内容", "aspect": "0:0"})
        finally:
            cli.generate_image = old
        self.assertEqual(cap["size"], studio.COVER_SIZE["16:9"], "脏比例回退横屏 16:9")

    def test_illustrate_skips_logo_watermark(self):
        # 配图＝画面内容：绝不贴 LOGO/来源水印（brand_logo=False）·封面/海报才贴。钉死这个接缝（单一真相源）。
        captured = {}
        real = cli._studio_make_image

        def spy(req, prompt, size, *, brand_logo=True):
            captured["brand_logo"] = brand_logo
            return _FAKE_IMG, None

        cli._studio_make_image = spy
        try:
            events = _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x", "text": "山间小路"})
        finally:
            cli._studio_make_image = real
        self.assertEqual(captured.get("brand_logo"), False, "配图出图后绝不贴 LOGO/水印（brand_logo 必须为 False）")
        self.assertTrue(any(e.get("type") == "image" for e in events))

    def test_illustrate_missing_model_error(self):
        events = _run(cli.cmd_studio_illustrate, {"text": "内容"})  # 无 baseURL/model
        self.assertEqual(events[0]["type"], "error")
        self.assertFalse(any(e.get("type") == "image" for e in events))

    def test_illustrate_missing_text_error(self):
        events = _run(cli.cmd_studio_illustrate, {"baseURL": "http://x/v1", "model": "img-x"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("字幕", events[0]["error"])

    def test_illustrate_gen_failure_reported(self):
        fake, _ = self._patch_gen(exc=RuntimeError("配额用尽"))
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x", "text": "内容"})
        finally:
            cli.generate_image = old
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "image" for e in events), "生图失败绝不冒出 image 事件")

    def test_illustrate_quota_429_is_humanized(self):
        """用户 2026-07-17 真机：选中字幕点「为这句话配图」，撞上海外生图额度用尽，
        上游甩回 HTTP 429 的一坨英文 JSON（usage_limit_reached）。字幕配图这条路过去**没走**生图错误翻译、
        把原始 JSON 直接抛给用户。这里钉死：现在必须翻成人话（额度用完/换模型），绝不再露状态码/英文/JSON。"""
        import io as _io
        import urllib.error as _ue
        body = (b'{"error":{"type":"usage_limit_reached",'
                b'"message":"The usage limit has been reached","plan_type":"free","resets_at":1786670315}}')
        exc = _ue.HTTPError("http://x/v1/images/generations", 429, "Too Many Requests", {}, _io.BytesIO(body))
        fake, _ = self._patch_gen(exc=exc)
        old = cli.generate_image
        cli.generate_image = fake
        try:
            events = _run(cli.cmd_studio_illustrate, {
                "baseURL": "http://x/v1", "model": "img-x", "text": "内容"})
        finally:
            cli.generate_image = old
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs, "额度用尽必须如实报错")
        msg = errs[0]["error"]
        self.assertNotIn("usage_limit_reached", msg, "绝不把英文错误类型甩给用户")
        self.assertNotIn("HTTP 429", msg, "绝不把冷冰冰的状态码甩给用户")
        self.assertNotIn("{", msg, "绝不把原始 JSON 甩给用户")
        self.assertTrue("额度" in msg or "限流" in msg, "要翻成人话：额度用完/被限流·换个生图模型")
        self.assertFalse(any(e.get("type") == "image" for e in events), "生图失败绝不冒出 image 事件")

    def test_registered_illustrate(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-illustrate"]).func, cli.cmd_studio_illustrate)


class TestStudioImageToVideo(unittest.TestCase):
    """studio-image-to-video（字幕配图一键图生视频·用户 2026-07-16）CLI 接缝：把配图作首帧 + 那句字幕 →
    视频大模型 → 一条 result 事件（{b64,mime,seconds}）+ done。缺 model/imageB64 友好 error；生成失败给中文人话
    （复用视频错误翻译，绝不把英文/状态码抛给用户）；视频较慢·进度用 status 事件播报。全程注入假视频、绝不连网。"""

    def _patch_video(self, result=None, exc=None):
        captured = {}

        def fake_generate_video(base_url, api_key, model, prompt, image_b64=None, image_mime="image/jpeg",
                                seconds=5, ratio="adaptive", poll_timeout=300, on_progress=None,
                                user_params=None, **kw):
            captured.update(base_url=base_url, model=model, prompt=prompt, image_b64=image_b64,
                            image_mime=image_mime, seconds=seconds, ratio=ratio, poll_timeout=poll_timeout,
                            user_params=user_params)
            if on_progress:
                on_progress(50)  # 触发一次进度回调，验证 status 事件真被播报出去
            if exc is not None:
                raise exc
            return result if result is not None else {"b64": "bW9jay1tcDQ=", "mime": "video/mp4"}

        return fake_generate_video, captured

    def test_happy_carries_image_and_caption(self):
        from owlagent_engine import video as _video
        fake, cap = self._patch_video()
        old = _video.generate_video
        _video.generate_video = fake
        try:
            events = _run(cli.cmd_studio_image_to_video, {
                "baseURL": "http://x/v1", "model": "seedance-x", "apiKey": "k",
                "imageB64": "aW1nLWJ5dGVz", "imageMime": "image/png",
                "text": "清晨的海边，渔船缓缓归港", "seconds": 5,
            })
        finally:
            _video.generate_video = old
        self.assertEqual([e.get("type") for e in events][-1], "done")
        results = [e for e in events if e.get("type") == "result"]
        self.assertEqual(len(results), 1, "应恰有一条 result 事件")
        self.assertEqual(results[0]["data"]["b64"], "bW9jay1tcDQ=")
        self.assertEqual(results[0]["data"]["mime"], "video/mp4")
        self.assertEqual(results[0]["data"]["seconds"], 5)
        self.assertEqual(cap["image_b64"], "aW1nLWJ5dGVz", "必须把这张配图字节作首帧交给视频大模型")
        self.assertEqual(cap["image_mime"], "image/png")
        self.assertIn("清晨的海边", cap["prompt"], "必须把配图对应的那句字幕一并交给视频大模型（用户明令）")
        self.assertTrue(any(e.get("type") == "status" for e in events), "视频较慢·应有进度 status 播报")

    def test_poll_timeout_ge_engine_budget(self):
        # 串接管道铁律（5e）：引擎轮询预算 480s < 后端 10 分钟铡刀——下游上限≥上游，防被拦腰砍。
        from owlagent_engine import video as _video
        fake, cap = self._patch_video()
        old = _video.generate_video
        _video.generate_video = fake
        try:
            _run(cli.cmd_studio_image_to_video, {"baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n"})
        finally:
            _video.generate_video = old
        self.assertEqual(cap["poll_timeout"], 480)

    def test_user_params_passed_through(self):
        # 用户为这个视频模型存过的「全面参数」（分辨率/比例/时长等）必须透传给平台（与网页对话同口径）。
        from owlagent_engine import video as _video
        fake, cap = self._patch_video()
        old = _video.generate_video
        _video.generate_video = fake
        try:
            _run(cli.cmd_studio_image_to_video, {
                "baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n", "userParams": {"resolution": "1080p"}})
        finally:
            _video.generate_video = old
        self.assertEqual(cap["user_params"], {"resolution": "1080p"})

    def test_ratio_defaults_adaptive(self):
        # 没选比例＝跟随首帧图（adaptive）·零回归：默认绝不强改画幅。
        from owlagent_engine import video as _video
        fake, cap = self._patch_video()
        old = _video.generate_video
        _video.generate_video = fake
        try:
            _run(cli.cmd_studio_image_to_video, {"baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n"})
        finally:
            _video.generate_video = old
        self.assertEqual(cap["ratio"], "adaptive", "没选比例→adaptive（跟随首帧图）")

    def test_ratio_from_selected_aspect(self):
        # 用户在按钮旁选了目标比例（含 1:1 与自定义）→ 作为 ratio 下发给视频大模型。
        from owlagent_engine import video as _video
        for aspect, want in (("16:9", "16:9"), ("9:16", "9:16"), ("1:1", "1:1"), ("7:3", "7:3")):
            fake, cap = self._patch_video()
            old = _video.generate_video
            _video.generate_video = fake
            try:
                _run(cli.cmd_studio_image_to_video, {
                    "baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n", "aspect": aspect})
            finally:
                _video.generate_video = old
            self.assertEqual(cap["ratio"], want, f"选了 {aspect} 应作为 ratio 下发")

    def test_ratio_bad_falls_back_adaptive(self):
        # 脏比例绝不塞给平台：回退 adaptive。
        from owlagent_engine import video as _video
        fake, cap = self._patch_video()
        old = _video.generate_video
        _video.generate_video = fake
        try:
            _run(cli.cmd_studio_image_to_video, {
                "baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n", "aspect": "abc"})
        finally:
            _video.generate_video = old
        self.assertEqual(cap["ratio"], "adaptive", "脏比例回退 adaptive")

    def test_missing_model_error(self):
        events = _run(cli.cmd_studio_image_to_video, {"imageB64": "aW1n"})  # 无 baseURL/model
        self.assertEqual(events[0]["type"], "error")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_missing_image_error(self):
        events = _run(cli.cmd_studio_image_to_video, {"baseURL": "http://x/v1", "model": "m"})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("配图", events[0]["error"])

    def test_gen_failure_friendly_reported(self):
        # 生成失败：走中文人话（复用视频错误翻译），绝不把英文/状态码抛给用户，也绝不冒出 result。
        from owlagent_engine import video as _video
        fake, _ = self._patch_video(exc=RuntimeError("quota exceeded"))
        old = _video.generate_video
        _video.generate_video = fake
        try:
            events = _run(cli.cmd_studio_image_to_video, {
                "baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n"})
        finally:
            _video.generate_video = old
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs, "生成失败应有 error 事件")
        self.assertFalse(any(e.get("type") == "result" for e in events), "生成失败绝不冒出 result 事件")

    def test_empty_video_reported(self):
        from owlagent_engine import video as _video
        fake, _ = self._patch_video(result={"b64": ""})  # 平台回了空
        old = _video.generate_video
        _video.generate_video = fake
        try:
            events = _run(cli.cmd_studio_image_to_video, {
                "baseURL": "http://x/v1", "model": "m", "imageB64": "aW1n"})
        finally:
            _video.generate_video = old
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-image-to-video"]).func, cli.cmd_studio_image_to_video)


class TestStudioSubtitle(unittest.TestCase):
    def test_segments_to_cues_srt_vtt(self):
        events = _run(cli.cmd_studio_subtitle, {
            "segments": [{"start": 0, "end": 4000, "text": "第一句话。第二句话。"}],
        })
        self.assertEqual(events[-1]["type"], "done")
        res = [e for e in events if e.get("type") == "result"]
        self.assertEqual(len(res), 1)
        data = res[0]["data"]
        self.assertGreaterEqual(len(data["cues"]), 2, "单段多句应逐句派生成多条 cue")
        self.assertTrue(data["srt"].strip(), "应产出 SRT 文本")
        self.assertIn("WEBVTT", data["vtt"], "应产出 VTT（带头）")
        self.assertIn("source", data["cues"][0])
        self.assertEqual(data["cues"][0]["source"], "asr-derived", "多句派生时间应诚实标 asr-derived")
        self.assertTrue(data.get("timing_note"), "应带诚实的时间轴说明")

    def test_audio_only_transcribes_without_faking_timing(self):
        # 只给录音、火山没给逐句时间（segments 空）：复用火山识别出整段文字，但**不编造时间轴**（cues 留空、如实注明）
        from owlagent_engine import volcvoice as _volc
        old_is, old_reco = _volc.is_volces, _volc.recognize_with_timing
        _volc.is_volces = lambda base_url: True
        _volc.recognize_with_timing = lambda base_url, api_key, model, audio_b64, fmt="wav": ("识别出来的整段文字", [])
        try:
            events = _run(cli.cmd_studio_subtitle, {
                "audioB64": "AAAA",
                "asrGen": {"baseURL": "https://ark.cn-beijing.volces.com", "model": "asr-x"},
            })
        finally:
            _volc.is_volces, _volc.recognize_with_timing = old_is, old_reco
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data.get("transcript"), "识别出来的整段文字")
        self.assertEqual(data.get("cues"), [], "无逐句时间：cues 必须留空，绝不编造时间轴")
        self.assertIn("时间", data.get("note", ""), "应如实说明缺少逐句时间轴")

    def test_audio_with_utterance_timing_makes_real_cues(self):
        # 火山返回逐句时间（utterances 带 start_time/end_time）：走和 segments 完全相同的排版管道，产出真 cues + SRT + VTT，
        # 同时保留整段文字供复制（用户 2026-07-14「继续优化录屏创作」：录音转字幕补齐逐句时间轴，不再只给整段文字）。
        from owlagent_engine import volcvoice as _volc
        old_is, old_reco = _volc.is_volces, _volc.recognize_with_timing
        _volc.is_volces = lambda base_url: True
        _volc.recognize_with_timing = lambda base_url, api_key, model, audio_b64, fmt="wav": (
            "你好世界这是第二句",
            [{"start": 0, "end": 1500, "text": "你好世界"},
             {"start": 1500, "end": 3200, "text": "这是第二句"}],
        )
        try:
            events = _run(cli.cmd_studio_subtitle, {
                "audioB64": "AAAA",
                "asrGen": {"baseURL": "https://ark.cn-beijing.volces.com", "model": "asr-x"},
            })
        finally:
            _volc.is_volces, _volc.recognize_with_timing = old_is, old_reco
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertGreaterEqual(len(data["cues"]), 2, "逐句时间应排出多条 cue（和 segments 同一管道）")
        self.assertIn("-->", data["srt"], "应产出 SRT 文本")
        self.assertIn("WEBVTT", data["vtt"], "应产出 VTT（带头）")
        self.assertEqual(data.get("transcript"), "你好世界这是第二句", "整段文字仍保留供复制")
        self.assertTrue(data.get("timing_note"), "应带诚实的时间轴说明")
        self.assertEqual(int(data["cues"][0]["start"]), 0, "首条 cue 从 0 起（真实时间轴，非编造）")

    def test_missing_source_is_friendly_error(self):
        events = _run(cli.cmd_studio_subtitle, {})
        self.assertEqual(events[0]["type"], "error")

    def test_registered_subtitle(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-subtitle"]).func, cli.cmd_studio_subtitle)


class TestStudioAnalyze(unittest.TestCase):
    def test_plan_mode_returns_frame_plan(self):
        # 只给时长：引擎抓不到帧，诚实回一份抽帧计划让客户端去抽（不连模型）
        events = _run(cli.cmd_studio_analyze, {"durationMs": 60000})
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data.get("mode"), "plan")
        self.assertTrue(isinstance(data.get("frame_plan"), list) and data["frame_plan"],
                        "plan 模式应回非空抽帧时间点列表")
        self.assertEqual(data["frame_plan"], studio.plan_frame_sampling(60000))

    def test_analyze_mode_vision_and_alignment(self):
        seen = {"calls": 0}

        def fake_vision(providers, system, user, image_data_urls, status_cb=None, timeout=180):
            seen["calls"] += 1
            return "画面：产品工作台"

        old = _digest._vision_describe
        _digest._vision_describe = fake_vision
        try:
            events = _run(cli.cmd_studio_analyze, {
                "providers": [{"baseURL": "http://x/v1", "model": "vl-x"}],
                "frames": [
                    {"t": 0, "dataUrl": "data:image/png;base64,AAAA"},
                    {"t": 6000, "dataUrl": "data:image/png;base64,BBBB"},
                ],
                "asrSentences": [{"start": 1000, "end": 3000, "text": "大家好"}],
            })
        finally:
            _digest._vision_describe = old
        self.assertEqual(seen["calls"], 2, "两帧应各调一次识图")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data.get("mode"), "analyze")
        kinds = [r["kind"] for r in data["alignment"]]
        self.assertIn("frame", kinds)
        self.assertIn("asr", kinds)
        ts = [r["t"] for r in data["alignment"]]
        self.assertEqual(ts, sorted(ts), "对齐表应按时间排序")

    def test_degrade_to_asr_only_when_no_vision(self):
        # 有语音句、但无识图模型/无帧：降级只按语音对齐，并如实注明
        events = _run(cli.cmd_studio_analyze, {
            "asrSentences": [{"start": 0, "end": 2000, "text": "开场白"}],
        })
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertTrue(any(r["kind"] == "asr" for r in data["alignment"]))
        self.assertFalse(any(r["kind"] == "frame" for r in data["alignment"]), "无帧时对齐表不该有画面行")
        self.assertTrue(data.get("note"), "降级应如实注明只按语音对齐")

    def test_nothing_is_friendly_error(self):
        events = _run(cli.cmd_studio_analyze, {})
        self.assertEqual(events[0]["type"], "error")

    def test_registered_analyze(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-analyze"]).func, cli.cmd_studio_analyze)


class TestStudioEdit(unittest.TestCase):
    def test_ai_edl_parsed_and_validated(self):
        def fake_summarize(providers, system, user, status_cb=None):
            return ('```json\n{"segments":[{"segId":"s0","start":0,"end":2000,"action":"keep"},'
                    '{"segId":"s1","start":2000,"end":5000,"action":"cut","reason":"空闲冗余"}]}\n```')

        old = _digest._summarize
        _digest._summarize = fake_summarize
        try:
            events = _run(cli.cmd_studio_edit, {
                "providers": [{"baseURL": "http://x/v1", "model": "chat-x"}],
                "totalMs": 10000,
                "context": "开场问候后有一段长时间无操作。",
            })
        finally:
            _digest._summarize = old
        self.assertEqual(events[-1]["type"], "done")
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "ai")
        self.assertTrue(data["validation"]["ok"], "合法 EDL 应通过安全校验")
        self.assertEqual(len(data["edl"]["segments"]), 2)

    def test_invalid_ai_edl_degrades_to_idle(self):
        # 模型输出废话解析不出 → 降级到光标空闲段自动剪辑（给了遥测就能出结果）
        def bad_summarize(providers, system, user, status_cb=None):
            return "抱歉，我不知道该怎么剪。"

        old = _digest._summarize
        _digest._summarize = bad_summarize
        try:
            events = _run(cli.cmd_studio_edit, {
                "providers": [{"baseURL": "http://x/v1", "model": "chat-x"}],
                "totalMs": 10000,
                "cursorTelemetry": [{"t": 0}, {"t": 1000}, {"t": 6000}],
            })
        finally:
            _digest._summarize = old
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "idle-fallback")
        self.assertTrue(data["validation"]["ok"])
        self.assertGreaterEqual(len(data["edl"]["segments"]), 1, "空闲段应被标为 cut")
        self.assertEqual(data["edl"]["segments"][0]["action"], "cut")

    def test_no_model_uses_idle_fallback(self):
        events = _run(cli.cmd_studio_edit, {
            "totalMs": 10000,
            "cursorTelemetry": [{"t": 0}, {"t": 500}, {"t": 5000}],
        })
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "idle-fallback")

    def test_no_model_no_telemetry_falls_to_silence(self):
        # 没模型、没光标遥测，但有语音时间轴 → 降级链最后一档「剪停顿」剪掉句间长间隔
        events = _run(cli.cmd_studio_edit, {
            "totalMs": 12000,
            "alignment": [
                {"t": 0, "kind": "asr", "text": "先说第一句", "end": 2000},
                {"t": 8000, "kind": "asr", "text": "隔了很久说第二句", "end": 10000},
            ],
        })
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "silence-fallback")
        self.assertGreaterEqual(len(data["edl"]["segments"]), 1, "句间长停顿应被标为 cut")
        self.assertEqual(data["edl"]["segments"][0]["action"], "cut")
        self.assertIn("剪停顿", data.get("note", ""))

    def test_idle_preferred_over_silence(self):
        # 同时有光标遥测和语音时间轴 → 优先『光标空闲段』（更贴近用户真实操作），不越级用剪停顿
        events = _run(cli.cmd_studio_edit, {
            "totalMs": 12000,
            "cursorTelemetry": [{"t": 0}, {"t": 1000}, {"t": 6000}],
            "alignment": [
                {"t": 0, "kind": "asr", "text": "一", "end": 2000},
                {"t": 8000, "kind": "asr", "text": "二", "end": 10000},
            ],
        })
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "idle-fallback")

    def test_invalid_ai_no_telemetry_degrades_to_silence(self):
        # 模型产废话、又没遥测，但有语音时间轴 → 沿降级链落到剪停顿，绝不硬报错
        def bad_summarize(providers, system, user, status_cb=None):
            return "我不知道怎么剪。"

        old = _digest._summarize
        _digest._summarize = bad_summarize
        try:
            events = _run(cli.cmd_studio_edit, {
                "providers": [{"baseURL": "http://x/v1", "model": "chat-x"}],
                "totalMs": 12000,
                "alignment": [
                    {"t": 0, "kind": "asr", "text": "一", "end": 2000},
                    {"t": 9000, "kind": "asr", "text": "二", "end": 11000},
                ],
            })
        finally:
            _digest._summarize = old
        data = [e for e in events if e.get("type") == "result"][0]["data"]
        self.assertEqual(data["source"], "silence-fallback")

    def test_no_model_no_telemetry_is_friendly_error(self):
        events = _run(cli.cmd_studio_edit, {"totalMs": 10000})
        self.assertEqual(events[0]["type"], "error")

    def test_no_basis_at_all_is_friendly_error(self):
        # 没模型、没遥测、对齐表里也没有语音行（只有画面帧）→ 无从判断，如实报错、绝不编造
        events = _run(cli.cmd_studio_edit, {
            "totalMs": 10000,
            "alignment": [{"t": 0, "kind": "frame", "desc": "开场画面"}],
        })
        self.assertEqual(events[0]["type"], "error")

    def test_missing_total_is_friendly_error(self):
        events = _run(cli.cmd_studio_edit, {"providers": [{"baseURL": "http://x/v1", "model": "m"}]})
        self.assertEqual(events[0]["type"], "error")

    def test_registered_edit(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-edit"]).func, cli.cmd_studio_edit)


class TestStudioOneClick(unittest.TestCase):
    """4.1 一键成片编排 CLI 接缝：按序驱动 6 步、步间传工程、逐步回报、单步降级、无模型也出可导出基础草稿。
    只钉『无模型也可自证』的部分（确定性剪辑 / 原片直通 / 联模型各步诚实跳过 / 导出转发）；AI 剪辑打桩 digest。
    红线：缺模型不阻塞、绝不编造、直通草稿始终可导出、导出失败诚实回报不丢逐步报告。"""

    _ALLOWED_STATUS = {"ok", "degraded", "empty", "skipped", "failed"}

    def _report(self, events):
        rep = [e for e in events if e.get("type") == "report"]
        self.assertTrue(rep, "应有一条逐步报告 report 事件")
        return {r["step"]: r for r in rep[-1]["report"]}

    def _result(self, events):
        rs = [e for e in events if e.get("type") == "result"]
        self.assertTrue(rs, "应有一条 result 事件")
        return rs[-1]["data"]

    def test_registered_oneclick(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-oneclick"]).func, cli.cmd_studio_oneclick)

    def test_missing_srcpaths_is_friendly_error(self):
        events = _run(cli.cmd_studio_oneclick, {"durations": [6.0]})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("素材", events[0]["error"])

    def test_zero_model_passthrough_draft(self):
        # 一个模型都没配、没遥测没语音 → 6 步全诚实跳过，底轨兜底为原片整段直通（基础草稿始终可导出）
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [6.0],
        })
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        self.assertEqual(set(rep.keys()), {"edit", "subtitle", "narration", "bgm", "cover", "pip"})
        self.assertTrue(all(r["status"] in self._ALLOWED_STATUS for r in rep.values()))
        self.assertEqual(rep["edit"]["status"], "skipped")
        self.assertIn("对话推理模型", rep["edit"]["reason"])
        for step in ("subtitle", "narration", "bgm", "cover", "pip"):
            self.assertEqual(rep[step]["status"], "skipped", f"{step} 缺模型应诚实跳过")
        data = self._result(events)
        self.assertEqual(data["project"]["segments"], [[0, 0.0, 6.0]], "底轨兜底为原片整段直通")

    def test_deterministic_idle_edit_degrades_and_cuts(self):
        # 没配对话模型但有光标遥测 → 智能剪辑降级为『光标空闲段自动剪辑』，剪掉中间那段长空闲
        tele = ([{"t": t} for t in range(0, 2001, 500)]
                + [{"t": t} for t in range(6000, 20001, 500)])  # 唯一空闲缝：2000..6000
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [20.0], "cursorTelemetry": tele,
        })
        rep = self._report(events)
        self.assertEqual(rep["edit"]["status"], "degraded", "无模型走确定性兜底应标 degraded")
        self.assertIn("空闲", rep["edit"]["reason"])
        segs = self._result(events)["project"]["segments"]
        self.assertEqual(segs, [[0, 0.0, 2.0], [0, 6.0, 20.0]], "剪掉 2..6s 空闲，保留前后两段")

    def test_deterministic_silence_edit_when_only_alignment(self):
        # 没模型没遥测但有语音时间轴 → 降级『剪停顿』，剪掉两句旁白之间的长间隔（绝不剪头尾）
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [20.0],
            "alignment": [
                {"t": 0, "kind": "asr", "text": "开场第一句", "end": 2000},
                {"t": 8000, "kind": "asr", "text": "隔了很久第二句", "end": 20000},
            ],
        })
        rep = self._report(events)
        self.assertEqual(rep["edit"]["status"], "degraded")
        self.assertIn("剪停顿", rep["edit"]["reason"])
        segs = self._result(events)["project"]["segments"]
        self.assertEqual(segs, [[0, 0.0, 2.0], [0, 8.0, 20.0]])

    def test_ai_edit_when_dialogue_configured(self):
        # 配了对话模型 → 智能剪辑走 AI（复用单一真相源 _ai_edl_decide）；桩返回一段合法 EDL 含一处 cut
        def fake_summarize(providers, system, user, status_cb=None):
            return ('{"segments":[{"segId":"s0","start":0,"end":3000,"action":"keep"},'
                    '{"segId":"s1","start":3000,"end":5000,"action":"cut","reason":"冗余"},'
                    '{"segId":"s2","start":5000,"end":10000,"action":"keep"}]}')

        old = _digest._summarize
        _digest._summarize = fake_summarize
        try:
            events = _run(cli.cmd_studio_oneclick, {
                "srcPaths": ["/m/rec.mp4"], "durations": [10.0],
                "capabilities": {"dialogue": True},
                "providers": [{"baseURL": "http://x/v1", "model": "chat-x"}],
            })
        finally:
            _digest._summarize = old
        rep = self._report(events)
        self.assertEqual(rep["edit"]["status"], "ok", "AI 剪辑跑通应标 ok")
        segs = self._result(events)["project"]["segments"]
        self.assertEqual(segs, [[0, 0.0, 3.0], [0, 5.0, 10.0]], "按 AI 的 cut 折算成保留补集")

    def test_ai_failure_degrades_to_passthrough_not_abort(self):
        # 配了对话模型但 AI 抛错、又没遥测没语音 → 单步不阻塞，底轨保留原片直通，诚实标 empty
        def boom(providers, system, user, status_cb=None):
            raise RuntimeError("配额用尽")

        old = _digest._summarize
        _digest._summarize = boom
        try:
            events = _run(cli.cmd_studio_oneclick, {
                "srcPaths": ["/m/rec.mp4"], "durations": [6.0],
                "capabilities": {"dialogue": True},
                "providers": [{"baseURL": "http://x/v1", "model": "chat-x"}],
            })
        finally:
            _digest._summarize = old
        self.assertEqual(events[-1]["type"], "done", "单步失败绝不阻塞整条流水线")
        rep = self._report(events)
        self.assertEqual(rep["edit"]["status"], "empty", "无可剪线索应诚实标 empty、不谎报剪过")
        self.assertEqual(self._result(events)["project"]["segments"], [[0, 0.0, 6.0]])

    def test_subtitle_from_existing_transcript(self):
        # 配了语音识别、且已有随录屏流入的转写（alignment 的 asr 逐句时间轴）→ 智能字幕不额外调模型，
        #   直接据转写生成字幕；两句间隔很短不触发剪停顿 → 底轨直通、字幕时间与源一致（秒）。
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [6.0],
            "capabilities": {"asr": True},
            "alignment": [
                {"t": 0, "kind": "asr", "text": "第一句", "end": 2000},
                {"t": 3000, "kind": "asr", "text": "第二句", "end": 5000},
            ],
        })
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        self.assertEqual(rep["subtitle"]["status"], "ok", "有转写就该真出字幕")
        cues = self._result(events)["project"]["cues"]
        self.assertEqual(cues, [{"start": 0.0, "end": 2.0, "text": "第一句"},
                                {"start": 3.0, "end": 5.0, "text": "第二句"}],
                         "字幕按转写生成、时间单位为成片秒")

    def test_subtitle_realigned_after_cut(self):
        # 剪辑先剪掉一段空闲，字幕必须跟着重映射到成片压缩后时间——源 8..10s 的第二句因前面剪掉 4s 应落到成片 4..6s。
        tele = ([{"t": t} for t in range(0, 2001, 500)]
                + [{"t": t} for t in range(6000, 20001, 500)])  # 空闲缝：2000..6000（剪掉 4s）
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [20.0],
            "capabilities": {"asr": True},
            "cursorTelemetry": tele,
            "alignment": [
                {"t": 0, "kind": "asr", "text": "开头", "end": 2000},
                {"t": 8000, "kind": "asr", "text": "结尾", "end": 10000},
            ],
        })
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        self.assertEqual(rep["edit"]["status"], "degraded")
        self.assertEqual(rep["subtitle"]["status"], "ok")
        data = self._result(events)
        self.assertEqual(data["project"]["segments"], [[0, 0.0, 2.0], [0, 6.0, 20.0]])
        self.assertEqual(data["project"]["cues"],
                         [{"start": 0.0, "end": 2.0, "text": "开头"},
                          {"start": 4.0, "end": 6.0, "text": "结尾"}],
                         "剪掉的 4s 之后的字幕整体前移、与成片对齐")

    def test_subtitle_empty_when_configured_but_no_transcript(self):
        # 配了语音识别、但没有可用转写（没跑出 / 静音）→ 诚实标 empty、绝不臆造字幕
        events = _run(cli.cmd_studio_oneclick, {
            "srcPaths": ["/m/rec.mp4"], "durations": [6.0],
            "capabilities": {"asr": True},
        })
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        self.assertEqual(rep["subtitle"]["status"], "empty")
        self.assertIn("暂无可用的语音转写", rep["subtitle"]["reason"])
        self.assertEqual(self._result(events)["project"]["cues"], [], "没转写就没字幕，绝不编造")

    def test_export_forwarded_when_outpath(self):
        # 给了 outPath → 顺带真跑合成导出（这里打桩），把工程原样透传，回 outPath + exportReport
        from owlagent_engine import screencut
        captured = {}

        def fake_export(srcs, out, base_segments, overlays, *, canvas=None, audio_tracks=None,
                        image_sources=None, poster_source=None, cues=None, cue_style=None,
                        output_effects=None, lead_gap_s=0.0, on_status=None):
            captured.update({"srcs": srcs, "out": out, "segments": base_segments,
                             "overlays": overlays, "canvas": canvas})
            return {"ok": True, "outPath": out, "report": {"segment_count": len(base_segments)}}

        old = screencut.export_composite
        screencut.export_composite = fake_export
        try:
            events = _run(cli.cmd_studio_oneclick, {
                "srcPaths": ["/m/rec.mp4"], "durations": [6.0], "outPath": "/m/film.mp4",
                "canvas": {"width": 1280, "height": 720},
            })
        finally:
            screencut.export_composite = old
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(captured["srcs"], ["/m/rec.mp4"])
        self.assertEqual(captured["segments"], [[0, 0.0, 6.0]], "直通底轨原样透传给导出")
        self.assertEqual(captured["canvas"], {"width": 1280, "height": 720, "fit": "contain"})
        data = self._result(events)
        self.assertEqual(data["outPath"], "/m/film.mp4")
        self.assertIn("exportReport", data)

    def test_export_derives_canvas_from_source_when_missing(self):
        # 降级红线：一键成片没带画布也要能出片——从底轨主素材真实尺寸推一张画布(_probe_dims→1920x1080)，
        # 透传给导出，绝不因「没显式给画布」就硬失败。
        from owlagent_engine import screencut
        captured = {}

        def fake_export(srcs, out, base_segments, overlays, *, canvas=None, audio_tracks=None,
                        image_sources=None, poster_source=None, cues=None, cue_style=None,
                        output_effects=None, lead_gap_s=0.0, on_status=None):
            captured["canvas"] = canvas
            return {"ok": True, "outPath": out, "report": {"segment_count": len(base_segments)}}

        old = screencut.export_composite
        old_probe = screencut._probe_dims
        screencut.export_composite = fake_export
        screencut._probe_dims = lambda ff, src: (1920, 1080)
        try:
            events = _run(cli.cmd_studio_oneclick, {
                "srcPaths": ["/m/rec.mp4"], "durations": [6.0], "outPath": "/m/film.mp4",
                # 刻意不给 canvas
            })
        finally:
            screencut.export_composite = old
            screencut._probe_dims = old_probe
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(captured["canvas"], {"width": 1920, "height": 1080, "fit": "contain"},
                         "没给画布时应从主素材真实尺寸推一张画布，绝不硬失败")

    def test_export_failure_is_honest_and_keeps_report(self):
        # 导出失败 → 诚实回 error（带上 reason 与逐步报告，绝不把已跑出的计划丢掉）
        # 没给画布、又探不到主素材尺寸(_probe_dims→(0,0)，模拟无 ffmpeg / 读不出) → 仍诚实硬失败，绝不假装出片。
        from owlagent_engine import screencut

        def fail_export(srcs, out, base_segments, overlays, **kwargs):
            return {"ok": False, "reason": "no_canvas", "message": "合成必须给定画布"}

        old = screencut.export_composite
        old_probe = screencut._probe_dims
        screencut.export_composite = fail_export
        screencut._probe_dims = lambda ff, src: (0, 0)
        try:
            events = _run(cli.cmd_studio_oneclick, {
                "srcPaths": ["/m/rec.mp4"], "durations": [6.0], "outPath": "/m/film.mp4",
            })
        finally:
            screencut.export_composite = old
            screencut._probe_dims = old_probe
        err = [e for e in events if e.get("type") == "error"]
        self.assertTrue(err, "导出失败应有 error 事件")
        self.assertEqual(err[-1]["reason"], "no_canvas")
        self.assertIn("report", err[-1], "导出失败也要带回逐步报告，别丢计划")
        self.assertFalse(any(e.get("type") == "done" for e in events), "失败不发 done")


class TestStudioTimelineExport(unittest.TestCase):
    """录屏创作「按时间线导出成片」CLI 接缝：把可编辑字幕轨的 cues 原样透传给 export_segments，
    让导出的成片真带上字幕（前端已按导出压缩时间重映射好，引擎侧只管烧）。
    改前必红：cmd_studio_timeline_export 当前不解析、不转发 cues，本类必红。"""

    def _patch_export(self, result=None):
        captured = {}

        def fake_export(src, out, segments, *, canvas=None, cues=None, cue_style=None,
                        output_effects=None, deblack=False, on_status=None):
            # 桩签名必须逐字跟随真 export_segments（含后加的 output_effects/deblack）——
            # 少一个关键字参数，cmd_studio_timeline_export 一转发就 TypeError（桩即真的等价替身·单一真相源）。
            captured["src"] = src
            captured["out"] = out
            captured["segments"] = segments
            captured["canvas"] = canvas
            captured["cues"] = cues
            captured["cue_style"] = cue_style
            captured["output_effects"] = output_effects
            captured["deblack"] = deblack
            return result if result is not None else {
                "ok": True, "outPath": out, "report": {"segments": len(segments)},
            }

        return fake_export, captured

    def test_cues_forwarded_to_export(self):
        from owlagent_engine import screencut
        fake, cap = self._patch_export()
        old = screencut.export_segments
        screencut.export_segments = fake
        try:
            events = _run(cli.cmd_studio_timeline_export, {
                "srcPath": "in.mp4", "outPath": "out.mp4",
                "segments": [[0, 5], [10, 15]],
                "cues": [{"start": 2, "end": 4, "text": "第一句"}],
            })
        finally:
            screencut.export_segments = old
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["cues"], [{"start": 2, "end": 4, "text": "第一句"}],
                         "CLI 必须把可编辑字幕轨的 cues 原样透传给 export_segments")

    def test_no_cues_forwards_none_or_empty(self):
        from owlagent_engine import screencut
        fake, cap = self._patch_export()
        old = screencut.export_segments
        screencut.export_segments = fake
        try:
            events = _run(cli.cmd_studio_timeline_export, {
                "srcPath": "in.mp4", "outPath": "out.mp4",
                "segments": [[0, 5]],
            })
        finally:
            screencut.export_segments = old
        self.assertEqual(events[-1]["type"], "done")
        self.assertIn(cap["cues"], (None, []), "没有字幕轨时 cues 传 None/空，绝不因此报错")

    def test_cue_style_forwarded_to_export(self):
        # 字幕颜色/位置样式（cueStyle）也要原样透传给 export_segments，导出的字幕才按用户选的颜色/位置烧
        from owlagent_engine import screencut
        fake, cap = self._patch_export()
        old = screencut.export_segments
        screencut.export_segments = fake
        try:
            events = _run(cli.cmd_studio_timeline_export, {
                "srcPath": "in.mp4", "outPath": "out.mp4",
                "segments": [[0, 5]],
                "cues": [{"start": 2, "end": 4, "text": "带样式"}],
                "cueStyle": {"color": "yellow", "position": "top"},
            })
        finally:
            screencut.export_segments = old
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["cue_style"], {"color": "yellow", "position": "top"},
                         "CLI 必须把字幕颜色/位置样式 cueStyle 原样透传给 export_segments")

    def test_no_cue_style_forwards_none(self):
        from owlagent_engine import screencut
        fake, cap = self._patch_export()
        old = screencut.export_segments
        screencut.export_segments = fake
        try:
            events = _run(cli.cmd_studio_timeline_export, {
                "srcPath": "in.mp4", "outPath": "out.mp4",
                "segments": [[0, 5]],
            })
        finally:
            screencut.export_segments = old
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["cue_style"], "没给 cueStyle 时传 None，引擎侧默认白字底部（零回归）")

    def test_registered_timeline_export(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-timeline-export"]).func,
                      cli.cmd_studio_timeline_export)


class TestStudioTimelineExportMulti(unittest.TestCase):
    """录屏创作「按时间线导出成片·多素材版」CLI 接缝：把**多个素材的清单** srcPaths、
    带素材下标的 segments（[[source,start,end(,effects)],…]）、画布 canvas、字幕 cues/cueStyle、
    整片效果 outputEffects 原样透传给 screencut.export_segments_multi（多素材拼接 → 共用同一条收尾）。
    诚实边界：多素材必给画布（各素材尺寸各异·逐段归一）；单素材的 deblack 逐素材各异故多素材版不带（不糊一刀错的）。
    改前必红：cmd_studio_timeline_export_multi 是本轮新加，桩即真的等价替身（单一真相源）。"""

    def _patch_export(self, result=None):
        captured = {}

        def fake_export_multi(srcs, out, segments, *, canvas=None, cues=None,
                              cue_style=None, output_effects=None, on_status=None):
            # 桩签名逐字跟随真 export_segments_multi（无 deblack）——少一个关键字参数，
            # cmd_studio_timeline_export_multi 一转发就 TypeError（桩即真的等价替身·单一真相源）。
            captured["srcs"] = srcs
            captured["out"] = out
            captured["segments"] = segments
            captured["canvas"] = canvas
            captured["cues"] = cues
            captured["cue_style"] = cue_style
            captured["output_effects"] = output_effects
            return result if result is not None else {
                "ok": True, "outPath": out,
                "report": {"segment_count": len(segments), "multi_track": True},
            }

        return fake_export_multi, captured

    def _drive(self, req, result=None):
        from owlagent_engine import screencut
        fake, cap = self._patch_export(result=result)
        old = screencut.export_segments_multi
        screencut.export_segments_multi = fake
        try:
            events = _run(cli.cmd_studio_timeline_export_multi, req)
        finally:
            screencut.export_segments_multi = old
        return events, cap

    def test_srcs_and_indexed_segments_forwarded(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5], [1, 1, 3]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["srcs"], ["a.mp4", "b.mp4"],
                         "CLI 必须把多素材清单 srcPaths 原样透传给 export_segments_multi")
        self.assertEqual(cap["segments"], [[0, 0, 5], [1, 1, 3]],
                         "带素材下标的时间线片段必须原样透传（source 是取自第几个素材）")
        self.assertEqual(cap["canvas"], {"width": 720, "height": 1280, "fit": "contain"},
                         "画布经 normalize_export_canvas 归一后透传（多素材必给画布·逐段归一）")

    def test_cues_and_style_forwarded(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
            "cues": [{"start": 1, "end": 3, "text": "拼接第一句"}],
            "cueStyle": {"color": "yellow", "position": "top"},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["cues"], [{"start": 1, "end": 3, "text": "拼接第一句"}],
                         "多素材版也要把可编辑字幕轨 cues 原样透传（共用同一条收尾烧字幕）")
        self.assertEqual(cap["cue_style"], {"color": "yellow", "position": "top"},
                         "字幕颜色/位置样式 cueStyle 也要原样透传")

    def test_output_effects_forwarded(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
            "outputEffects": ["beautify", "progress"],
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["output_effects"], ["beautify", "progress"],
                         "整片输出效果清单 outputEffects 也要原样透传（拼好后整片整体套一遍）")

    def test_no_cues_style_effects_forward_none(self):
        # 都不给时透传 None，引擎侧走各自默认（零回归）
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["cues"])
        self.assertIsNone(cap["cue_style"])
        self.assertIsNone(cap["output_effects"])

    def test_bad_canvas_forwards_none(self):
        # 脏/缺画布经 normalize_export_canvas → None，如实交给引擎去报 no_canvas（绝不自己歪着拼）
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]],
            "canvas": {"width": 0, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["canvas"], "画布不合法时透传 None，由 export_segments_multi 诚实报 no_canvas")

    def test_missing_srcpaths_honest_error(self):
        events, _ = self._drive({
            "outPath": "out.mp4", "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("srcPaths", events[-1]["error"])

    def test_empty_srcpaths_honest_error(self):
        events, _ = self._drive({
            "srcPaths": [], "outPath": "out.mp4", "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("srcPaths", events[-1]["error"])

    def test_blank_path_in_srcpaths_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4", "   "], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("空", events[-1]["error"], "素材清单里有空路径要如实报错，绝不静默丢")

    def test_missing_outpath_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("outPath", events[-1]["error"])

    def test_missing_segments_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("segments", events[-1]["error"])

    def test_engine_failure_reason_propagated(self):
        # 引擎返回不 ok（如 no_canvas）时，CLI 要把 message + reason 如实上浮，绝不假装导出过
        events, _ = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        }, result={"ok": False, "reason": "no_canvas", "message": "多素材拼接必须给定画布（尺寸），无法凭空拼起"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["reason"], "no_canvas")
        self.assertIn("画布", events[-1]["error"])

    def test_registered_timeline_export_multi(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-timeline-export-multi"]).func,
                      cli.cmd_studio_timeline_export_multi)


class TestStudioTimelineExportComposite(unittest.TestCase):
    """录屏创作「按时间线导出成片·画中画合成版」CLI 接缝：把多素材清单 srcPaths、底轨 segments、
    **叠加层 overlays（[{source,s,e,t,x,y,w,h},…]）**、画布 canvas、字幕 cues/cueStyle、整片效果 outputEffects
    原样透传给 screencut.export_composite（底轨顺拼 + 画中画叠合 + 带声叠加层混音 → 共用同一条收尾）。
    改前必红：cmd_studio_timeline_export_composite 是本轮新加，桩即真的等价替身（单一真相源）。"""

    def _patch_export(self, result=None):
        captured = {}

        def fake_export_composite(srcs, out, base_segments, overlays, *, canvas=None, audio_tracks=None,
                                  image_sources=None, poster_source=None, cues=None, cue_style=None,
                                  output_effects=None, lead_gap_s=0.0, on_status=None):
            # 桩签名逐字跟随真 export_composite（overlays 是第 4 个位置参数·audio_tracks/image_sources/poster_source 是关键字参数）——少一个关键字参数或位置对不上，
            # cmd_studio_timeline_export_composite 一转发就 TypeError（桩即真的等价替身·单一真相源）。
            captured["srcs"] = srcs
            captured["out"] = out
            captured["segments"] = base_segments
            captured["overlays"] = overlays
            captured["canvas"] = canvas
            captured["audio_tracks"] = audio_tracks
            captured["image_sources"] = image_sources
            captured["poster_source"] = poster_source
            captured["cues"] = cues
            captured["cue_style"] = cue_style
            captured["output_effects"] = output_effects
            return result if result is not None else {
                "ok": True, "outPath": out,
                "report": {"segment_count": len(base_segments), "overlay_count": len(overlays), "composite": True},
            }

        return fake_export_composite, captured

    def _drive(self, req, result=None):
        from owlagent_engine import screencut
        fake, cap = self._patch_export(result=result)
        old = screencut.export_composite
        screencut.export_composite = fake
        try:
            events = _run(cli.cmd_studio_timeline_export_composite, req)
        finally:
            screencut.export_composite = old
        return events, cap

    def test_base_segments_and_overlays_forwarded(self):
        events, cap = self._drive({
            "srcPaths": ["desktop.mp4", "camera.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 8]],
            "overlays": [{"source": 1, "s": 0, "e": 8, "t": 0,
                          "x": 0.7, "y": 0.05, "w": 0.28, "h": 0.28}],
            "canvas": {"width": 1280, "height": 720},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["srcs"], ["desktop.mp4", "camera.mp4"],
                         "CLI 必须把多素材清单 srcPaths 原样透传给 export_composite")
        self.assertEqual(cap["segments"], [[0, 0, 8]], "底轨时间线片段必须原样透传")
        self.assertEqual(cap["overlays"], [{"source": 1, "s": 0, "e": 8, "t": 0,
                                            "x": 0.7, "y": 0.05, "w": 0.28, "h": 0.28}],
                         "画中画叠加层 overlays 必须原样透传（source/s/e/t/x/y/w/h）")
        self.assertEqual(cap["canvas"], {"width": 1280, "height": 720, "fit": "contain"},
                         "画布经 normalize_export_canvas 归一后透传（合成必给画布）")

    def test_missing_overlays_forwards_empty_list(self):
        # 不给 overlays 时透传空列表（合成版退化成底轨顺拼·绝不 None 让引擎报错）
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["overlays"], [], "缺 overlays 时透传空列表")

    def test_non_list_overlays_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "overlays": {"source": 1},
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("overlays", events[-1]["error"])

    def test_audios_forwarded(self):
        # 纯音频轨 audios（字幕配音/配乐·[{source,s,e,t}]）必须原样透传给 export_composite 的 audio_tracks 参数
        events, cap = self._drive({
            "srcPaths": ["desktop.mp4", "voice.wav"], "outPath": "out.mp4",
            "segments": [[0, 0, 8]],
            "audios": [{"source": 1, "s": 0, "e": 4, "t": 2}],
            "canvas": {"width": 1280, "height": 720},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["audio_tracks"], [{"source": 1, "s": 0, "e": 4, "t": 2}],
                         "纯音频轨 audios 必须透传到 export_composite 的 audio_tracks（字幕配音落到成片音轨）")

    def test_missing_audios_forwards_empty_list(self):
        # 不给 audios 时透传空列表（零回归·现有合成导出丝毫不受影响·绝不 None 让引擎报错）
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["audio_tracks"], [], "缺 audios 时透传空列表")

    def test_non_list_audios_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "audios": {"source": 1},
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("audios", events[-1]["error"])

    def test_image_sources_forwarded(self):
        # 静态图源下标 imageSources（字幕一键配图落成的图片素材·[下标…]）必须原样透传给 export_composite 的 image_sources
        events, cap = self._drive({
            "srcPaths": ["desktop.mp4", "pic.png"], "outPath": "out.mp4",
            "segments": [[0, 0, 8]],
            "overlays": [{"source": 1, "s": 0, "e": 3, "t": 1, "x": 0.6, "y": 0.05, "w": 0.3, "h": 0.3}],
            "imageSources": [1],
            "canvas": {"width": 1280, "height": 720},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["image_sources"], [1],
                         "静态图源下标 imageSources 必须透传到 export_composite 的 image_sources（图循环成视频流叠上）")

    def test_missing_image_sources_forwards_empty_list(self):
        # 不给 imageSources 时透传空列表（零回归·现有合成导出全按视频·丝毫不受影响·绝不 None 让引擎报错）
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["image_sources"], [], "缺 imageSources 时透传空列表")

    def test_non_list_image_sources_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "imageSources": {"idx": 1},
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("imageSources", events[-1]["error"])

    def test_poster_source_forwarded(self):
        # 智能海报背景下标 posterSource（草稿参数一键生成的背景图·单个下标）必须原样透传给 export_composite 的 poster_source
        events, cap = self._drive({
            "srcPaths": ["desktop.mp4", "poster.png"], "outPath": "out.mp4",
            "segments": [[0, 0, 8]],
            "posterSource": 1,
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["poster_source"], 1,
                         "智能海报下标 posterSource 必须透传到 export_composite 的 poster_source（垫到成片底层留白处）")

    def test_missing_poster_source_forwards_none(self):
        # 不给 posterSource 时透传 None（零回归·现有合成导出无海报·丝毫不受影响）
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["poster_source"], "缺 posterSource 时透传 None（无海报）")

    def test_non_int_poster_source_forwards_none(self):
        # posterSource 非整数（字符串/布尔/浮点脏值）→ 当没配·透传 None（绝不拿脏值让引擎越界·export_composite 再复核）
        for bad in ("1", True, {"idx": 1}, [1]):
            events, cap = self._drive({
                "srcPaths": ["a.mp4", "b.png"], "outPath": "out.mp4",
                "segments": [[0, 0, 5]], "posterSource": bad,
                "canvas": {"width": 720, "height": 1280},
            })
            self.assertEqual(events[-1]["type"], "done", bad)
            self.assertIsNone(cap["poster_source"], f"posterSource 非整数({bad!r}) → 当没配透传 None")

    def test_cues_style_effects_forwarded(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4", "b.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]],
            "overlays": [{"source": 1, "s": 0, "e": 3, "t": 1, "x": 0.6, "y": 0.6, "w": 0.3, "h": 0.3}],
            "canvas": {"width": 720, "height": 1280},
            "cues": [{"start": 1, "end": 3, "text": "画中画讲解"}],
            "cueStyle": {"color": "yellow", "position": "top"},
            "outputEffects": ["beautify"],
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(cap["cues"], [{"start": 1, "end": 3, "text": "画中画讲解"}],
                         "合成版也要把可编辑字幕轨 cues 原样透传（共用同一条收尾烧字幕）")
        self.assertEqual(cap["cue_style"], {"color": "yellow", "position": "top"})
        self.assertEqual(cap["output_effects"], ["beautify"])

    def test_no_cues_style_effects_forward_none(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["cues"])
        self.assertIsNone(cap["cue_style"])
        self.assertIsNone(cap["output_effects"])

    def test_bad_canvas_forwards_none(self):
        events, cap = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 0, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(cap["canvas"], "画布不合法时透传 None，由 export_composite 诚实报 no_canvas")

    def test_missing_srcpaths_honest_error(self):
        events, _ = self._drive({
            "outPath": "out.mp4", "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("srcPaths", events[-1]["error"])

    def test_blank_path_in_srcpaths_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4", "   "], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("空", events[-1]["error"])

    def test_missing_outpath_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "segments": [[0, 0, 5]],
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("outPath", events[-1]["error"])

    def test_missing_segments_honest_error(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "canvas": {"width": 720, "height": 1280},
        })
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("segments", events[-1]["error"])

    def test_engine_failure_reason_propagated(self):
        events, _ = self._drive({
            "srcPaths": ["a.mp4"], "outPath": "out.mp4",
            "segments": [[0, 0, 5]], "canvas": {"width": 720, "height": 1280},
        }, result={"ok": False, "reason": "render_failed", "message": "画中画合成导出失败，请稍后重试"})
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["reason"], "render_failed")
        self.assertIn("画中画", events[-1]["error"])

    def test_registered_timeline_export_composite(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-timeline-export-composite"]).func,
                      cli.cmd_studio_timeline_export_composite)


class TestBuildSubtitleCorrectFn(unittest.TestCase):
    """2.8 视觉纠错闭包装配（cli._build_subtitle_correct_fn）：据画面帧 frames + 对话模型 providers，
    造一个「拿画面里的屏幕文字 / 专有名词纠正语音识别同音词 / 术语」的闭包。缺画面 / 缺模型 → None（降级只走语音识别，§9.1）；
    逐行对应、行数对不上或模型失败一律退回原字幕（绝不错位、绝不瞎改）。真机识图质量靠 7e，这里打桩 digest._summarize 只钉编排。"""

    _P = [{"baseURL": "https://api.x.com", "model": "m", "apiKey": "k"}]
    _F = [{"t": 0.0, "desc": "屏幕上写着 OwlAgent 智能体"}]

    def _patch_summarize(self, fn):
        old = _digest._summarize
        _digest._summarize = fn
        self.addCleanup(lambda: setattr(_digest, "_summarize", old))

    def test_no_frames_returns_none(self):
        self.assertIsNone(cli._build_subtitle_correct_fn({"providers": self._P}))

    def test_no_providers_returns_none(self):
        self.assertIsNone(cli._build_subtitle_correct_fn({"frames": self._F}))

    def test_provider_without_model_ignored(self):
        req = {"frames": self._F, "providers": [{"baseURL": "https://api.x.com"}]}  # 缺 model → 不算可用
        self.assertIsNone(cli._build_subtitle_correct_fn(req))

    def test_frames_without_desc_returns_none(self):
        req = {"frames": [{"t": 1.0}, {"t": 2.0, "desc": "   "}], "providers": self._P}  # 没有任何画面文字
        self.assertIsNone(cli._build_subtitle_correct_fn(req))

    def test_working_fn_applies_only_differing_lines(self):
        self._patch_summarize(lambda providers, system, user: "OwlAgent 智能体是个好工具\n第二句话")
        fn = cli._build_subtitle_correct_fn({"frames": self._F, "providers": self._P})
        self.assertIsNotNone(fn)
        cues = [{"start": 0.0, "end": 2.0, "text": "猫头鹰agent 是个好工具"},
                {"start": 2.0, "end": 4.0, "text": "第二句话"}]
        out, changed = fn(cues)
        self.assertEqual(out[0]["text"], "OwlAgent 智能体是个好工具", "同音词按画面纠正")
        self.assertEqual(out[1]["text"], "第二句话", "本来就对的原样不动")
        self.assertEqual(changed, 1, "只改了一行、如实计 1 处")

    def test_frame_text_reaches_system_prompt(self):
        seen = {}

        def cap(providers, system, user):
            seen["system"] = system
            seen["user"] = user
            return user  # 原样回、等于不改

        self._patch_summarize(cap)
        fn = cli._build_subtitle_correct_fn({"frames": self._F, "providers": self._P})
        fn([{"start": 0.0, "end": 2.0, "text": "一句话"}])
        self.assertIn("OwlAgent 智能体", seen.get("system", ""), "画面里的专有名词要进纠错系统提示当依据")

    def test_model_exception_keeps_original(self):
        def boom(*a, **k):
            raise RuntimeError("纠错模型连不上")

        self._patch_summarize(boom)
        fn = cli._build_subtitle_correct_fn({"frames": self._F, "providers": self._P})
        cues = [{"start": 0.0, "end": 2.0, "text": "原句一"}, {"start": 2.0, "end": 4.0, "text": "原句二"}]
        out, changed = fn(cues)
        self.assertEqual([c["text"] for c in out], ["原句一", "原句二"], "模型失败退原文，绝不连累出片")
        self.assertEqual(changed, 0)

    def test_line_count_mismatch_keeps_original(self):
        self._patch_summarize(lambda *a, **k: "只回了一行")  # 输入 2 行、只回 1 行 → 整批退原文
        fn = cli._build_subtitle_correct_fn({"frames": self._F, "providers": self._P})
        cues = [{"start": 0.0, "end": 2.0, "text": "原句一"}, {"start": 2.0, "end": 4.0, "text": "原句二"}]
        out, changed = fn(cues)
        self.assertEqual([c["text"] for c in out], ["原句一", "原句二"], "行数对不上一律退原文，绝不错位")
        self.assertEqual(changed, 0)

    def test_empty_cues_no_model_call(self):
        called = {"n": 0}

        def counting(*a, **k):
            called["n"] += 1
            return ""

        self._patch_summarize(counting)
        fn = cli._build_subtitle_correct_fn({"frames": self._F, "providers": self._P})
        out, changed = fn([])
        self.assertEqual(out, [])
        self.assertEqual(changed, 0)
        self.assertEqual(called["n"], 0, "没字幕就别白问模型")


class TestStudioTextVideo(unittest.TestCase):
    """4.2 图文成片 CLI 接缝：文章→分镜→逐镜配图/配音（打桩）→工程装配→（给 outPath 真导出）。
    单镜失败不连累整片、零图诚实报错不产假片、子命令已注册。"""

    def _result(self, events):
        rs = [e for e in events if e.get("type") == "result"]
        self.assertTrue(rs, "应有 result")
        return rs[-1]["data"]

    def _patch(self):
        from owlagent_engine import tts as _tts
        old_t, old_i = _tts.generate_speech, cli._studio_make_image

        def fake_tts(base_url, api_key, model, text, **kw):
            return {"b64": "QUJD", "mime": "audio/mpeg", "ext": "mp3"}

        def fake_img(req, prompt, size, **kw):
            return [{"b64": "aVBORw0KGgo=", "mime": "image/png"}], ""

        _tts.generate_speech, cli._studio_make_image = fake_tts, fake_img
        return old_t, old_i, _tts

    def test_registered(self):
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-textvideo"]).func, cli.cmd_studio_textvideo)

    def test_empty_text_friendly_error(self):
        events = _run(cli.cmd_studio_textvideo, {"text": "  "})
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("文字", events[0]["error"])

    def test_full_flow_assembles_project(self):
        old_t, old_i, _tts = self._patch()
        try:
            events = _run(cli.cmd_studio_textvideo, {
                "text": "大家好。今天我们介绍这款产品。它很好用。谢谢。",
                "imageGen": {"baseURL": "http://v/img", "model": "img-x"},
                "voiceGen": {"baseURL": "http://v/tts", "model": "tts-x"},
            })
        finally:
            _tts.generate_speech, cli._studio_make_image = old_t, old_i
        self.assertEqual(events[-1]["type"], "done")
        data = self._result(events)
        proj = data["project"]
        self.assertTrue(proj["segments"], "每镜配图都落成底轨段")
        self.assertEqual(len(proj["imageSources"]), len(proj["segments"]), "配图全部标记为图源")
        self.assertEqual(len(proj["audios"]), len(proj["cues"]), "每镜配音对齐每一镜")
        texts = [c["text"] for c in proj["cues"]]
        self.assertTrue(any("这款产品" in t for t in texts), "字幕来自文章原文")
        self.assertTrue(all(r["ok"] for r in data["report"]), "各镜配图/配音都成功时 report 全 ok")

    def test_no_image_model_is_honest_error(self):
        events = _run(cli.cmd_studio_textvideo, {"text": "一段文字。",
                                                 "voiceGen": {"baseURL": "http://v/tts", "model": "tts-x"}})
        # 没配生图模型→一张图都产不出→诚实报错（不产假片；配音步的进度状态在前故不取第一条）
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs, "无图可出必须诚实报错")
        self.assertIn("配图", errs[-1]["error"])


class TestOneClickModelRunners(unittest.TestCase):
    """一键成片·联模型四步（解说/配乐/封面海报/画中画）执行器：模型调用全部打桩（digest/tts/music/_studio_make_image），
    钉「取用—调用—校验—降级」通路：配置就绪就真产出并进工程（audios/posterSource/overlays+imageSources），
    没配或模型无产出就诚实跳过/空贡献、绝不编造。"""

    _ALIGN = [{"t": 0, "kind": "asr", "text": "第一句重点", "end": 2000},
              {"t": 3000, "kind": "asr", "text": "第二句补充", "end": 5000}]
    _PROV = [{"baseURL": "http://x/v1", "model": "chat-x"}]

    def _req(self, **kw):
        base = {"srcPaths": ["/m/rec.mp4"], "durations": [6.0],
                "capabilities": {"dialogue": True, "voice": True, "music": True, "image": True, "asr": True},
                "providers": list(self._PROV), "alignment": list(self._ALIGN)}
        base.update(kw)
        return base

    def _report(self, events):
        rep = [e for e in events if e.get("type") == "report"]
        self.assertTrue(rep, "应有逐步报告")
        return {r["step"]: r for r in rep[-1]["report"]}

    def _result(self, events):
        rs = [e for e in events if e.get("type") == "result"]
        self.assertTrue(rs, "应有 result")
        return rs[-1]["data"]

    def _patch_all(self, draft="各位好，这是一条解说词。", pick='{"images":[0],"videos":[]}'):
        """桩：digest 第一次调用回解说稿、第二次（pip 挑句）回挑选 JSON；tts/music/image 各回一小块真字节。"""
        from owlagent_engine import tts as _tts
        from owlagent_engine import music as _music
        calls = {"tts": None, "music": None, "img": [], "digest_users": []}
        old_d, old_t, old_m, old_i = _digest._summarize, _tts.generate_speech, _music.generate_music, cli._studio_make_image

        def fake_summarize(providers, system, user, status_cb=None):
            calls["digest_users"].append(user)
            return pick if "images" in system or "images" in user else draft

        def fake_tts(base_url, api_key, model, text, **kw):
            calls["tts"] = text
            return {"b64": "QUJD", "mime": "audio/mpeg", "ext": "mp3"}

        def fake_music(base_url, api_key, model, prompt, **kw):
            calls["music"] = {"prompt": prompt, "instrumental": kw.get("instrumental")}
            return {"b64": "QUJD", "mime": "audio/mpeg", "ext": "mp3"}

        def fake_img(req, prompt, size, **kw):
            calls["img"].append({"prompt": prompt, "size": size})
            return [{"b64": "aVBORw0KGgo=", "mime": "image/png"}], ""

        _digest._summarize, _tts.generate_speech, _music.generate_music, cli._studio_make_image = (
            fake_summarize, fake_tts, fake_music, fake_img)
        return calls, (old_d, old_t, old_m, old_i, _tts, _music)

    def test_all_four_steps_produce_into_project(self):
        from owlagent_engine import tts as _tts
        from owlagent_engine import music as _music
        calls, (old_d, old_t, old_m, old_i, _t1, _m1) = self._patch_all()
        try:
            events = _run(cli.cmd_studio_oneclick, self._req(
                voiceGen={"baseURL": "http://v/tts", "model": "tts-x"},
                musicGen={"baseURL": "http://v/music", "model": "mus-x"},
                imageGen={"baseURL": "http://v/img", "model": "img-x"},
                title="产品讲解"))
        finally:
            _digest._summarize, _tts.generate_speech, _music.generate_music, cli._studio_make_image = old_d, old_t, old_m, old_i
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        for step in ("narration", "bgm", "cover", "pip"):
            self.assertEqual(rep[step]["status"], "ok", f"{step} 配齐模型应真产出标 ok")
        data = self._result(events)
        proj = data["project"]
        # 解说+配乐 → 两条纯音频轨，源文件已登记进 srcPaths（下标引用）
        self.assertEqual(len(proj["audios"]), 2, "解说+配乐各落一条音频轨")
        self.assertEqual(len(proj["srcPaths"]), 5, "原素材+解说音+配乐音+海报+配图 五份媒体都登记进同一份 srcPaths（下标引用）")
        self.assertIn("第一句重点", calls["digest_users"][0], "解说拟稿要把字幕内容喂给对话模型（关联性强）")
        self.assertEqual(calls["tts"], "各位好，这是一条解说词。", "TTS 合成的是模型拟好的解说稿")
        self.assertTrue(calls["music"]["instrumental"], "配乐必须是纯音乐（无人声）")
        self.assertIsNotNone(proj["posterSource"], "封面海报衬底下标已就位")
        # 画中画：挑第 0 句重点 → 叠加层落在那句出现的时刻 t=0、时长=那句时长 2s、标记为图源
        self.assertEqual(len(proj["overlays"]), 1)
        ov = proj["overlays"][0]
        self.assertEqual((ov["t"], round(ov["e"] - ov["s"], 3)), (0.0, 2.0), "配图叠在那句字幕出现的时刻与时长")
        self.assertIn(ov["source"], proj.get("imageSources") or [], "静态图叠加层必须标记为图源（导出循环成定长画面流）")
        self.assertIn("第一句重点", calls["img"][-1]["prompt"], "配图提示词取自那句字幕（关联性强）")

    def test_steps_skip_honestly_without_configs(self):
        # capabilities 说配了、但请求里没带真配置（voiceGen/musicGen/imageGen 缺）→ 各步诚实空贡献/说明，绝不编造产出
        from unittest import mock

        # 请求仍带对话模型。剪辑会先问它一次，模拟该次没有产出，避免解析测试域名。
        with mock.patch.object(_digest, "_summarize", return_value="") as dialogue:
            events = _run(cli.cmd_studio_oneclick, self._req())
        dialogue.assert_called_once()
        self.assertIn("EDL", dialogue.call_args.args[1])
        self.assertEqual(events[-1]["type"], "done")
        rep = self._report(events)
        for step in ("narration", "bgm", "cover", "pip"):
            self.assertIn(rep[step]["status"], ("empty", "skipped"), f"{step} 没真配置必须诚实跳过/空贡献")
        proj = self._result(events)["project"]
        self.assertEqual(proj["audios"], [])
        self.assertIsNone(proj["posterSource"])
        self.assertEqual(proj["overlays"], [])


class TestStudioQa(unittest.TestCase):
    def test_registered_and_success_uses_result_done(self):
        from unittest import mock
        from owlagent_engine import videoqa

        report = {
            "technical_pass": True, "content_pass": None, "needs_visual_review": True,
            "findings": [], "checks": {},
        }
        with mock.patch.object(videoqa, "run_qa", return_value=report) as run:
            events = _run(cli.cmd_studio_qa, {"srcPath": "synthetic.mp4"})
        run.assert_called_once_with({"srcPath": "synthetic.mp4"})
        self.assertEqual([e["type"] for e in events], ["result", "done"])
        self.assertEqual(events[0]["data"], report)
        self.assertIs(cli.build_parser().parse_args(["studio-qa"]).func, cli.cmd_studio_qa)

    def test_technical_failure_is_honest_error_event(self):
        from unittest import mock
        from owlagent_engine import videoqa

        report = {
            "technical_pass": False, "content_pass": None, "needs_visual_review": True,
            "findings": [{"severity": "error", "code": "decode_failed", "message": "全量音视频解码失败"}],
            "checks": {"decode": {"status": "failed"}},
        }
        with mock.patch.object(videoqa, "run_qa", return_value=report):
            events = _run(cli.cmd_studio_qa, {"srcPath": "broken.mp4"})
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "error")
        self.assertEqual(events[0]["reason"], "decode_failed")
        self.assertIn("解码失败", events[0]["error"])
        self.assertEqual(events[0]["report"], report)

    def test_invalid_json_does_not_invoke_qa(self):
        from unittest import mock
        from owlagent_engine import videoqa

        with mock.patch.object(videoqa, "run_qa") as run:
            events = _run(cli.cmd_studio_qa, "{")
        run.assert_not_called()
        self.assertEqual(events, [{"type": "error", "error": "请求格式错误"}])

    def test_report_path_writes_only_requested_json(self):
        import os
        import tempfile
        from unittest import mock
        from owlagent_engine import videoqa

        with tempfile.TemporaryDirectory() as work:
            path = os.path.join(work, "qa.json")
            base = videoqa._finalize(videoqa._base_report("synthetic"))
            with mock.patch.object(videoqa, "_run_qa", return_value=base):
                events = _run(cli.cmd_studio_qa, {"srcPath": "unused", "reportPath": path})
            self.assertEqual([e["type"] for e in events], ["result", "done"])
            self.assertEqual(os.listdir(work), ["qa.json"])
            with open(path, "r", encoding="utf-8") as handle:
                written = json.load(handle)
            self.assertTrue(written["technical_pass"])
            self.assertEqual(written["checks"]["report"], {"status": "passed", "path": path})
            self.assertIsNone(written["content_pass"])
            self.assertTrue(written["needs_visual_review"])


class TestStudioTmpCleanup(unittest.TestCase):
    """★2026-09-12 审查发现⑤：一键成片/图文成片的生成资产临时目录原先全程无清理（磁盘只增不减）——
    修法＝引擎进程退出即清（atexit rmtree）。钉死两处建目录后紧跟登记清理。"""

    def test_gen_tmp_dirs_registered_for_cleanup(self):
        import os
        p = os.path.join(os.path.dirname(__file__), "..", "owlagent_engine", "cli_studio.py")
        with io.open(p, encoding="utf-8") as f:
            src = f.read().replace("\r\n", "\n")
        for marker in ("owl-oneclick-gen-", "owl-textvideo-"):
            i = src.find(marker)
            self.assertTrue(i > 0, f"{marker} 临时目录必须在")
            tail = src[i:i + 400]
            self.assertIn("atexit.register", tail, f"{marker} 建目录后必须紧跟 atexit 登记清理（不再只增不减）")
            self.assertIn("rmtree", tail)


if __name__ == "__main__":
    unittest.main()

