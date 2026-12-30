# -*- coding: utf-8 -*-
"""门禁：2026-08-18 用户真机「客户分析任务死循环」三处根因的修复钉死。

真机事故链（114 步：操控浏览器 84 次 + 执行命令 15 次，被用户手动按停）：
  ① read_file 对图片一律「二进制文件、不便读取文字」→ 模型想看图没有正路，只好自己写脚本
     压缩/合 PDF/切图、再开浏览器 file:/// 截图认字——多此一举还绕进死胡同；
  ② 浏览器 open 拿不存在的 file:/// 地址 → 后端 502 ERR_FILE_NOT_FOUND → 模型看不懂就再试，
     84 次原地打转；
  ③ 引擎对「同一动作反复失败还反复重试」没有任何熔断（动手闸只管光探查不动手、且要挂编程计划）。
  另：那张图是长截图（高度是普通图好几倍），整图喂视觉模型会被等比压小、字看不清——
  用户明令「长图先切再识图、不要简单粗暴压缩（大是因为长、不是分辨率高）」。

本模块钉死的断言：
  A. read_file 读图片 → 交识图模型逐字转录（【图片·已识图读取】抬头）；无识图模型 → 如实说 + 明令别绕路；
     识图抛异常 → 如实报失败、绝不假装读到；
  B. 长图 → 竖切成多段、每段**保持原分辨率**（不整图压缩）、一次调用全带上、按段转录；宽 >4096（真高分辨率）
     才等比压宽；切段失败 → 退整图一张、绝不因此读不了图；
  C. 浏览器 open 本地 file:/// → 先过 fsafety 读闸 + 验真伪：不存在 → 如实说 + 摆出目录实况 + 明令别拿同一
     地址反复打开（打不开不是没加载好，是真不在）；存在 → 放行走真导航（测试用空闲端口，只验过闸后的传输层）；
  D. 同工具连败熔断：硬失败连续 8 次 → 熔断 3 拍（回「换路子」如实指引）→ 放 1 次试探（败则重新整段熔断）；
     该工具一成功立刻清零解除；**别的工具成功不清它的账**（真机正是穿插着成功脚本、浏览器连败没断）；
     RPA 确定性回放豁免；失败判定只认硬失败（side.error/硬失败话术/退出码非 0），软指引（没点成/没打进）不算。
全程离线：monkeypatch digest._vision_describe，绝不连网、绝不真开浏览器、绝不真跑识图。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest

from owlagent_engine import digest, tools


def _stub_tool(fn):
    return {"description": "连败熔断门禁测试桩", "parameters": {"type": "object", "properties": {}},
            "execute": fn, "danger": "low", "terminal": False}


class _ImgBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_loopbrk_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._old_providers = tools._CHAT_PROVIDERS
        self._old_vd = digest._vision_describe
        tools._CHAT_PROVIDERS = [{"model": "gpt-4o", "api_key": "x", "base_url": "http://127.0.0.1:1/v1"}]
        tools._READ_SERVED.clear()
        tools._FAIL_STREAK.clear()
        tools._IMG_VISION_CACHE.clear()
        tools._FOLDER_READ_CURSOR.clear()
        tools._FILE_STATE.clear()

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old_providers
        digest._vision_describe = self._old_vd
        tools._READ_SERVED.clear()
        tools._FAIL_STREAK.clear()
        tools._IMG_VISION_CACHE.clear()
        tools._FOLDER_READ_CURSOR.clear()
        tools._FILE_STATE.clear()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    @staticmethod
    def _mk_png(w, h, labels=()):
        from PIL import Image, ImageDraw

        im = Image.new("RGB", (w, h), "white")
        d = ImageDraw.Draw(im)
        for i, lab in enumerate(labels):
            d.text((20, 40 + i * (h // max(1, len(labels) or 1))), lab, fill="black")
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return buf.getvalue()


class TestReadFileImageVision(_ImgBase):
    def test_image_read_via_vision_model(self):
        seen = {}

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            seen["urls"] = urls
            seen["user"] = user
            return "图里的字：报价十二万、下周签合同。"

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "shot.png"), "wb") as fh:
            fh.write(self._mk_png(400, 300, ["hello"]))
        out = tools.tool_read_file({"path": "shot.png"})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("【文件：shot.png｜图片·已识图读取】", out, "识图回执应有统一抬头")
        self.assertIn("报价十二万", out, "识图模型转录的内容应原样回给模型")
        self.assertEqual(len(seen["urls"]), 1, "普通图不切段、一张整读")

    def test_same_image_re_read_serves_cached_no_double_vision(self):
        calls = []

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            calls.append(1)
            return "内容ABC"

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "shot.png"), "wb") as fh:
            fh.write(self._mk_png(400, 300))
        first = tools.tool_read_file({"path": "shot.png"})
        first = first.get("text") if isinstance(first, dict) else first
        second = tools.tool_read_file({"path": "shot.png"})  # 同图复读：复用缓存再给一份（真机曾因此被逼出「复制文件」绕路）
        second = second.get("text") if isinstance(second, dict) else second
        self.assertEqual(len(calls), 1, "同一张图本轮内只该真识图一次（复读走缓存复用）")
        self.assertIn("内容ABC", first)
        self.assertIn("内容ABC", second, "复读必须把内容再给一份——拒给只会逼模型复制文件绕路")
        self.assertIn("复用", second, "复读回执如实标注是同一份识读结果的复用")
        self.assertNotIn("刚完整读过", second, "图片复读绝不再走『刚读过不重贴』的拒绝话术")

    def test_external_change_gate_serves_fresh_content_then_edit_passes(self):
        # 真机 2026-08-18：docx「先别改·被外部改」×3、被迫整篇复读再试——改成拦＋递最新内容＋刷新基准，
        # 模型看到最新内容后**下一发编辑直接过**，不用再往返一轮 read_file。
        p = os.path.join(self._tmp, "稿.md")
        with open(p, "w", encoding="utf-8") as fh:
            fh.write("第一版内容。\n")
        tools.tool_read_file({"path": "稿.md"})
        with open(p, "w", encoding="utf-8") as fh:  # 「外部」改了它（时间+内容都变）
            fh.write("第二版：外部刚改的新内容。\n")
        out = tools.tool_edit_file({"path": "稿.md", "old": "第二版：外部刚改的新内容。", "new": "第二版：已并入我的修改。"})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("先别改", out, "被外部改动过必须先拦（绝不悄悄盖掉别人的新改动）")
        self.assertIn("外部刚改的新内容", out, "拦截回执里直接递上最新内容（这就是那次重读）")
        self.assertIn("基准已刷新", out)
        out2 = tools.tool_edit_file({"path": "稿.md", "old": "第二版：外部刚改的新内容。", "new": "第二版：已并入我的修改。"})
        out2 = out2.get("text") if isinstance(out2, dict) else out2
        self.assertNotIn("先别改", out2, "看到最新内容后（基准已刷新）下一发编辑直接过")
        self.assertIn("替换 1 处", out2, "第二发真正改上了")
        with open(p, "r", encoding="utf-8") as fh:
            self.assertIn("已并入我的修改", fh.read(), "编辑真正落盘")

    def test_external_change_gate_edit_document_same_flow(self):
        p = os.path.join(self._tmp, "报告.md")
        with open(p, "w", encoding="utf-8") as fh:
            fh.write("初稿：旧结论。\n")
        tools.tool_read_file({"path": "报告.md"})
        with open(p, "w", encoding="utf-8") as fh:  # 「外部」改动
            fh.write("初稿：新结论（外部更新）。\n")
        out = tools.tool_edit_document({"path": "报告.md", "operations": [{"op": "replace_text", "find": "旧结论", "text": "新结论"}]})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("先别改", out)
        self.assertIn("外部更新", out, "edit_document 拦截回执同样递上最新内容")
        out2 = tools.tool_edit_document({"path": "报告.md", "operations": [{"op": "replace_text", "find": "新结论（外部更新）", "text": "定稿结论"}]})
        out2 = out2.get("text") if isinstance(out2, dict) else out2
        self.assertNotIn("先别改", out2, "基准已刷新，第二发直接过")
        self.assertIn("保存", out2)

    def test_vision_cache_shared_between_read_file_and_read_folder(self):
        calls = []

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            calls.append(1)
            return "截图内容XYZ"

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "note.txt"), "w", encoding="utf-8") as fh:
            fh.write("文本内容1")
        with open(os.path.join(self._tmp, "shot.png"), "wb") as fh:
            fh.write(self._mk_png(300, 300))
        tools._IMG_VISION_CACHE.clear()
        try:
            tools.tool_read_file({"path": "shot.png"})
            out = tools.tool_read_folder({"path": "."})  # 整夹读：图片走同一份缓存，不再烧第二次识图
            out = out.get("text") if isinstance(out, dict) else out
            self.assertEqual(len(calls), 1, "read_file 已识读过的图，read_folder 复用缓存、绝不重复烧")
            self.assertIn("文本内容1", out, "文件夹里的文本照常读到")
            self.assertIn("截图内容XYZ", out, "图片识读正文并入整夹结果")
            self.assertIn("〔图片：shot.png｜识图读取〕", out, "图片块有自己的〔图片：…〕抬头")
        finally:
            tools._IMG_VISION_CACHE.clear()

    def test_read_folder_images_capped_and_honest(self):
        calls = []

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            calls.append(1)
            return "第%d张截图的内容" % len(calls)

        digest._vision_describe = fake_vd
        sub = os.path.join(self._tmp, "shots")
        os.makedirs(sub, exist_ok=True)
        for i in range(10):  # 超出单次 8 张上限：如实说明、绝不静默丢
            with open(os.path.join(sub, "s%02d.png" % i), "wb") as fh:
                fh.write(self._mk_png(200, 200, ["s%02d" % i]))  # 每张内容不同（同一张图按内容只识一次·2026-09-27 F-16）
        tools._IMG_VISION_CACHE.clear()
        tools._FOLDER_READ_CURSOR.clear()
        try:
            out = tools.tool_read_folder({"path": "."})
            out = out.get("text") if isinstance(out, dict) else out
            self.assertEqual(len(calls), 8, "单次整夹识读封顶 8 张")
            self.assertIn("另有 2 张图片本次没识读", out, "超出的张数如实说明并指 read_file 逐张读")
            self.assertIn("第1张截图的内容", out)
        finally:
            tools._IMG_VISION_CACHE.clear()
            tools._FOLDER_READ_CURSOR.clear()

    def test_read_folder_images_no_vision_honest_skip(self):
        calls = []
        digest._vision_describe = lambda *a, **k: calls.append(1) or "不该被调"
        tools._CHAT_PROVIDERS = []
        with open(os.path.join(self._tmp, "note.txt"), "w", encoding="utf-8") as fh:
            fh.write("文本内容2")
        with open(os.path.join(self._tmp, "shot.png"), "wb") as fh:
            fh.write(self._mk_png(200, 200))
        tools._FOLDER_READ_CURSOR.clear()
        try:
            out = tools.tool_read_folder({"path": "."})
            out = out.get("text") if isinstance(out, dict) else out
            self.assertFalse(calls, "没识图模型绝不空跑识图")
            self.assertIn("图片(需识图模型)", out, "图片按「需识图模型」如实计入跳过原因")
            self.assertIn("文本内容2", out, "文本照常读")
        finally:
            tools._FOLDER_READ_CURSOR.clear()

    def test_no_vision_model_honest_no_detour(self):
        called = []
        digest._vision_describe = lambda *a, **k: called.append(1) or "不该被调"
        tools._CHAT_PROVIDERS = []
        with open(os.path.join(self._tmp, "1.jpg"), "wb") as fh:
            fh.write(self._mk_png(300, 200))
        out = tools.tool_read_file({"path": "1.jpg"})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("不识图", out, "无识图模型时如实说明")
        self.assertIn("绝不要自己绕路", out, "明令禁止再走压缩/转PDF/切图/开浏览器的歪路")
        self.assertFalse(called, "没有识图模型时绝不空跑识图调用")
        self.assertNotIn("二进制文件", out, "绝不再回那句逼模型绕路的「二进制文件」")

    def test_vision_error_honest(self):
        def boom(*a, **k):
            raise RuntimeError("识图服务 503")

        digest._vision_describe = boom
        with open(os.path.join(self._tmp, "p.png"), "wb") as fh:
            fh.write(self._mk_png(300, 200))
        out = tools.tool_read_file({"path": "p.png"})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("识图失败", out)
        self.assertIn("503", out)


class TestLongImageSplit(_ImgBase):
    def test_long_image_split_keeps_full_resolution(self):
        seen = {}

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            seen["urls"] = urls
            seen["user"] = user
            return "【第1段】顶部内容…【第2段】中部内容…【第3段】底部内容…"

        digest._vision_describe = fake_vd
        # 真机形态：宽 1080、高 9600 的长截图（高度是普通图十几倍）——按用户要求「先切再识图、不压缩」
        with open(os.path.join(self._tmp, "long.png"), "wb") as fh:
            fh.write(self._mk_png(1080, 9600))
        out = tools.tool_read_file({"path": "long.png"})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertGreaterEqual(len(seen["urls"]), 3, "长图应竖切成多段")
        self.assertIn("长图已按从上到下分", out, "回执如实说明已分段")
        self.assertIn("按段顺序", seen["user"], "提示词要求按段逐段转录")
        from PIL import Image

        raw0 = base64.b64decode(seen["urls"][0].split(",", 1)[1])
        w0, h0 = Image.open(io.BytesIO(raw0)).size
        self.assertEqual(w0, 1080, "每段保持原图全宽——绝不整图压缩（大是因为长、不是分辨率高）")
        self.assertEqual(h0, 3000, "每段高度为切段上限")
        raw_last = base64.b64decode(seen["urls"][-1].split(",", 1)[1])
        wl, hl = Image.open(io.BytesIO(raw_last)).size
        self.assertEqual(9600 - hl, (len(seen["urls"]) - 1) * (3000 - 150), "各段首尾相接、带 150px 重叠衔接")

    def test_normal_image_not_split(self):
        seen = {}

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            seen["urls"] = urls
            return "内容"

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "ok.png"), "wb") as fh:
            fh.write(self._mk_png(800, 600))
        tools.tool_read_file({"path": "ok.png"})
        self.assertEqual(len(seen["urls"]), 1, "普通图绝不切段")

    def test_genuinely_wide_image_narrowed_proportionally(self):
        seen = {}

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            seen["urls"] = urls
            return "内容"

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "wide.png"), "wb") as fh:
            fh.write(self._mk_png(6000, 800))  # 真高分辨率（宽 6000）——这不是长图
        tools.tool_read_file({"path": "wide.png"})
        self.assertEqual(len(seen["urls"]), 1, "宽图不切段")
        from PIL import Image

        raw0 = base64.b64decode(seen["urls"][0].split(",", 1)[1])
        w0, _ = Image.open(io.BytesIO(raw0)).size
        self.assertEqual(w0, 2048, "真高分辨率宽图等比压到 2048 宽（高按同比例、字保持清晰）")

    def test_splitter_fails_safe_to_whole_image(self):
        urls, note = tools._split_long_image_for_vision(b"\x00not-an-image")
        self.assertEqual(len(urls), 1, "解码失败退整图一张")
        self.assertEqual(note, "", "无段说明")
        raw = base64.b64decode(urls[0].split(",", 1)[1])
        self.assertEqual(raw, b"\x00not-an-image", "原样字节、绝不丢")


class TestBrowserLocalFilePrecheck(_ImgBase):
    def setUp(self):
        super().setUp()
        self._old_tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        self._old_port = os.environ.get("OWLAGENT_PORT")
        self._old_gate = tools._ALLOW_BROWSER
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "gate-test-token"
        os.environ["OWLAGENT_PORT"] = "59999"  # 空闲端口：存在文件过闸后走真导航也只会传输层失败，绝不碰真浏览器
        tools._ALLOW_BROWSER = True  # 本类走 run_tool 全链：开 browser 权限闸（tearDown 恢复）

    def tearDown(self):
        tools._ALLOW_BROWSER = self._old_gate
        if self._old_tok is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = self._old_tok
        if self._old_port is None:
            os.environ.pop("OWLAGENT_PORT", None)
        else:
            os.environ["OWLAGENT_PORT"] = self._old_port
        super().tearDown()

    def test_nonexistent_local_file_honest_receipt_with_dir_listing(self):
        with open(os.path.join(self._tmp, "a.txt"), "w", encoding="utf-8") as fh:
            fh.write("x")
        with open(os.path.join(self._tmp, "b.jpg"), "wb") as fh:
            fh.write(self._mk_png(10, 10))
        url = "file:///" + (self._tmp + "/shot/ghost.jpg").replace("\\", "/")
        out = tools.tool_browser({"action": "open", "url": url})
        out = out.get("text") if isinstance(out, dict) else out
        self.assertIn("这个本地文件不存在", out, "预检如实告知不存在")
        self.assertIn("实际有", out, "把目录里实际有什么摆出来（一步指路，不给 502 谜语）")
        self.assertIn("a.txt", out)
        self.assertIn("绝不要拿同一个不存在的地址反复打开", out, "明令断掉「再试一次」的死循环")

    def test_existing_local_file_passes_precheck_to_transport(self):
        p = os.path.join(self._tmp, "ok.png")
        with open(p, "wb") as fh:
            fh.write(self._mk_png(50, 50))
        url = "file:///" + p.replace("\\", "/")
        out, _ = tools.run_tool("browser", {"action": "open", "url": url})
        # 过了预检 → 走真导航 → 空闲端口连接失败 → 「操控浏览器失败」硬失败话术（连败熔断按前缀记账）
        self.assertIn("操控浏览器失败", out)
        self.assertNotIn("这个本地文件不存在", out, "存在的文件过预检、不被存在性误拦")


class TestFailStreakBreaker(_ImgBase):
    NAME = "_tbr_stub"

    def setUp(self):
        super().setUp()
        self._fail = {"on": True}
        tools.TOOLS[self.NAME] = _stub_tool(
            lambda a: ({"text": "工具执行出错：boom", "side": {}} if self._fail["on"] else "干成了")
        )

    def tearDown(self):
        tools.TOOLS.pop(self.NAME, None)
        tools._FAIL_STREAK.clear()
        super().tearDown()

    def _call(self):
        return tools.run_tool(self.NAME, {})

    def test_consecutive_failures_trip_breaker_then_probe(self):
        for i in range(tools._FAIL_STREAK_LIMIT):  # 前 8 次：照常执行、次次失败入账
            out, _ = self._call()
            self.assertIn("boom", out, "第 %d 次应仍真执行（未到熔断阈值）" % (i + 1))
        self.assertEqual(tools._FAIL_STREAK[self.NAME]["n"], tools._FAIL_STREAK_LIMIT)
        for _ in range(tools._FAIL_STREAK_BLOCK_N):  # 9~11 次：熔断拦下、回「换路子」指引
            out, side = self._call()
            self.assertIn("熔断", out)
            self.assertTrue(side.get("error"))
        out, _ = self._call()  # 第 12 次：放一次试探（前提是已换做法；这里仍失败）
        self.assertIn("boom", out, "被拦满 3 拍后应放一次试探")
        self.assertEqual(tools._FAIL_STREAK[self.NAME]["blocked"], 0, "试探失败后重新整段熔断")
        out, side = self._call()
        self.assertIn("熔断", out, "试探又败 → 再次熔断")

    def test_success_clears_streak(self):
        for _ in range(3):
            self._call()
        self.assertEqual(tools._FAIL_STREAK[self.NAME]["n"], 3)
        self._fail["on"] = False
        out, _ = self._call()
        self.assertIn("干成了", out)
        self.assertNotIn(self.NAME, tools._FAIL_STREAK, "该工具一成功立刻清零解除")

    def test_other_tool_success_does_not_clear(self):
        # 真机教训：模型穿插跑成功的脚本、浏览器连败却从没断——所以**别的工具成功不清它的账**
        tools.TOOLS["_tbr_other"] = _stub_tool(lambda a: "别的工具成功了")
        try:
            for _ in range(3):
                self._call()
            tools.run_tool("_tbr_other", {})
            self.assertEqual(tools._FAIL_STREAK[self.NAME]["n"], 3, "别的工具成功不清它的连败账")
        finally:
            tools.TOOLS.pop("_tbr_other", None)

    def test_rpa_replay_exempt(self):
        old = dict(tools._RPA_REPLAY)
        tools._RPA_REPLAY["on"] = True
        try:
            for _ in range(20):
                out, _ = self._call()
                self.assertIn("boom", out, "RPA 确定性回放不该被熔断拦腰打断")
            self.assertNotIn(self.NAME, tools._FAIL_STREAK, "回放不记账")
        finally:
            tools._RPA_REPLAY.clear()
            tools._RPA_REPLAY.update(old)

    def test_failure_detection_rules(self):
        f = tools._tool_failed_receipt
        self.assertTrue(f("（工作目录 C:\\x，退出码 1）", {}), "命令退出码非 0＝硬失败")
        self.assertFalse(f("（工作目录 C:\\x，退出码 0）", {}), "退出码 0 不算失败")
        self.assertTrue(f("操控浏览器失败（HTTP 502）：x", {}))
        self.assertTrue(f("x", {"error": True}), "side.error＝硬失败")
        self.assertFalse(f("没点成「下一页」——页面上多半没有正好这个文字", {}), "软指引不算失败（在引导换法）")
        self.assertFalse(f("已打开：某页（https://x）", {}))


class TestKbHarvestImages(_ImgBase):
    """知识库长任务（batchextract.walk_and_extract）图片识读门禁：截图也是知识库的正材料（2026-08-18 收口）。"""

    def _harvest(self):
        from owlagent_engine import batchextract

        events = []
        batchextract.walk_and_extract(self._tmp, batch_chars=120000, on_event=events.append)
        return events

    @staticmethod
    def _done(events):
        return [e for e in events if e.get("type") == "done"][-1]

    def test_images_transcribed_into_batches(self):
        calls = []

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            calls.append(1)
            return "截图要点：客户要 EXW 报价8500美元、8月22日到访。" + "细节" * 10

        digest._vision_describe = fake_vd
        with open(os.path.join(self._tmp, "note.txt"), "w", encoding="utf-8") as fh:
            fh.write("文本材料。")
        for i in range(2):
            with open(os.path.join(self._tmp, "shot%d.png" % i), "wb") as fh:
                fh.write(self._mk_png(300, 300, ["shot%d" % i]))  # 每张内容不同（同一张图按内容只识一次）
        events = self._harvest()
        joined = "".join(e["text"] for e in events if e.get("type") == "batch")
        self.assertEqual(len(calls), 2, "两张图各真识图一次")
        self.assertIn("EXW 报价8500美元", joined, "图片识读正文要进知识库批次")
        self.assertIn("（识图读取）", joined)
        self.assertIn("文本材料。", joined)
        self.assertEqual(self._done(events)["extracted"], 3, "两张图＋一份文本都算入已提取")

    def test_no_vision_honest_skip(self):
        digest._vision_describe = lambda *a, **k: (_ for _ in ()).throw(AssertionError("不该被调"))
        tools._CHAT_PROVIDERS = []
        with open(os.path.join(self._tmp, "note.txt"), "w", encoding="utf-8") as fh:
            fh.write("文本材料。")
        with open(os.path.join(self._tmp, "shot.png"), "wb") as fh:
            fh.write(self._mk_png(200, 200))
        events = self._harvest()
        done = self._done(events)
        self.assertIn("图片(需识图模型)", done["skip_reasons"], "没识图模型→如实报因，绝不冒充读过")
        self.assertEqual(done["extracted"], 1, "文本照常入库")

    def test_cap_honest(self):
        from owlagent_engine import batchextract

        calls = []

        def fake_vd(providers, system, user, urls, status_cb=None, timeout=180):
            calls.append(1)
            return "第%d张截图的内容。" % len(calls) + "x" * 300  # 各不相同：别撞入库去重

        digest._vision_describe = fake_vd
        for i in range(3):
            with open(os.path.join(self._tmp, "s%d.png" % i), "wb") as fh:
                fh.write(self._mk_png(200, 200, ["s%d" % i]))  # 每张内容不同（同一张图按内容只识一次）
        old_cap = batchextract._IMG_VISION_CAP
        batchextract._IMG_VISION_CAP = 2  # 测试口径：上限压到 2
        try:
            events = self._harvest()
        finally:
            batchextract._IMG_VISION_CAP = old_cap
        done = self._done(events)
        self.assertEqual(done["extracted"], 2, "上限内两张入库")
        self.assertIn("图片(超出单次识读上限2张)", done["skip_reasons"], "超限如实报数（可分批再跑），绝不悄悄吞")


if __name__ == "__main__":
    unittest.main()
