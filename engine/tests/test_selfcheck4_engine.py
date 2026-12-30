"""2026-09-24 第四份自检（v2）第一批·引擎：
N8 说明里点名的工具必须真存在（悬空引用当场红）、流程运行汇总不是每个入口都给——写明替代做法；
N9 来源写在哪分场合；C2 同段三连去一、海报两句归位；N13 刚设计划不复述空档案、项目根没认出来不白占名额；
B5 深层列目录也给凭据标 🔒；B4 搜索结果文件只留最近 20 份。
用户「你决定」后补的两件：B2 挂着步骤计划时往外发数据 / 对外发布 / 改系统设置三类仍要当场确认；
"""
import os
import re
import tempfile
import time
import unittest
from pathlib import Path

from owlagent_engine import tools  # 先 tools：引擎模块互相引用，反过来先导子模块会循环导入
from owlagent_engine import fsafety
from owlagent_engine import prompt as P

# 说明里用反引号写、带下划线（工具的命名方式）却不是工具的——全是参数名 / 取值，逐个登记在这里。
#   工具改了名或删了、说明里的引用还在，下面第一条当场红；真加了新参数名，照实补进来。
NON_TOOL_SNAKE = {
    "capture_read", "capture_start", "delete_row", "deliver_as", "edit_target", "ensure_foreground", "from_screenshot",
    "image_roles", "insert_row", "maximize_window", "open_app", "open_chat", "per_pages", "qr_data", "reference_images",
    "replace_index", "replace_text", "send_message", "set_cell", "source_path", "switch_window", "to_x", "to_y", "with_images",
}


def _texts():
    yield "工具说明", P.TOOL_GUIDE
    yield "回答协议", P.RESPONSE_PROTOCOL
    for k, p in P._RULE_PACKS.items():
        yield "规则包 " + k, P._pack_text(p)
    for n, t in tools.TOOLS.items():
        yield "工具 " + n, str(t.get("description") or "")
        for pn, ps in ((t.get("parameters") or {}).get("properties") or {}).items():
            yield "参数 %s.%s" % (n, pn), str((ps or {}).get("description") or "")


class TestNoDanglingToolRefs(unittest.TestCase):
    def test_every_snake_name_in_backticks_is_a_real_tool_or_a_registered_param(self):
        bad, seen = [], set()
        for src, txt in _texts():
            for m in re.finditer(r"`([a-z][a-z0-9]*_[a-z0-9_]+)`", txt):
                n = m.group(1)
                seen.add(n)
                if n not in tools.TOOLS and n not in NON_TOOL_SNAKE:
                    bad.append("%s：`%s`" % (src, n))
        self.assertEqual(bad, [], "说明里点名了不存在的工具（改名 / 删掉后引用没跟上），模型照着调会白费一回合：\n" + "\n".join(bad))
        self.assertEqual(NON_TOOL_SNAKE & set(tools.TOOLS), set(), "登记成「参数名」的里混进了真工具名")
        self.assertEqual(NON_TOOL_SNAKE - seen, set(), "登记表里有已经没人用的名字——删掉，别让清单只增不减")

    def test_run_status_mention_comes_with_fallback_when_tool_missing(self):
        # 网页对话的普通同事、定时任务手里没有 rpa_run_status：拼一份不给它的系统提示，替代做法必须在。
        #   2026-09-25 自检 F-04 起更进一步：没有它时连名字都不提（只删「有它就用它」那半句），替代做法一字不少
        exposed = {n for n in tools.TOOLS if n != "rpa_run_status"}
        sp = P.build_system_prompt(exposed_tools=exposed)
        self.assertNotIn("rpa_run_status", sp, "本轮没有这件工具就别点名它")
        i = sp.index("这类**运行情况**")
        seg = sp[i:i + 200]
        self.assertIn("`rpa_list_flows`", seg, "替代做法必须还在")
        self.assertIn("rpa_list_flows", {n for n in tools.TOOLS}, "替代做法点名的工具必须真存在")
        full = P.build_system_prompt(exposed_tools=set(tools.TOOLS))
        self.assertIn("有 `rpa_run_status` 就用它", full, "有这件工具时照旧教模型用它")


class TestPromptWording(unittest.TestCase):
    def test_source_attribution_by_scene(self):
        rp = P.RESPONSE_PROTOCOL
        i = rp.index("来源写在哪分场合")
        seg = rp[i:i + 200]
        for k in ("对话里回答用户", "参考资料", "对外话术"):
            self.assertIn(k, seg)
        for k in ("依据来源", "来源必须明确、可追溯", "绝不编造来源"):  # 原有钉住的措辞一字不动
            self.assertIn(k, rp)

    def test_generated_claim_rule_said_once_in_its_block(self):
        g = P.TOOL_GUIDE
        self.assertNotIn("没调 `make_document` 就一个字都不许说已生成", g, "同一段里同一句话说三遍——去掉重复的那句")
        self.assertEqual(g.count("只有真的调用了 `make_document`、并拿到它返回的文件回执之后"), 1)
        self.assertIn("要交付文档就**必须这一轮真的把 `make_document` 调出来**", g, "后半句的要求照旧在")

    def test_poster_sentences_live_in_poster_pack(self):
        pack = P._pack_text(P._RULE_PACKS["poster"])
        core = P.tool_guide_core(set(tools.TOOLS))
        for k in ("直接调用 `make_image`", "不挂任务计划", "左上角只保留与全图连续的背景", "LOGO 与二维码由系统贴真图"):
            self.assertIn(k, pack, "海报的做法跟着海报规则包走")
            self.assertNotIn(k, core, "常驻说明里不再留半截海报做法（「这份文案」在这里没有出处）")
        self.assertNotIn("与上面 PPT 铁律不冲突", P.TOOL_GUIDE)


class TestProgressBriefNotEchoedOnSet(unittest.TestCase):
    def setUp(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._EXPLORE_HINTS.clear()
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)
        self._tmp = tempfile.TemporaryDirectory()
        self.proj = Path(self._tmp.name) / "site"
        self.proj.mkdir()
        (self.proj / "index.html").write_text("<html></html>", encoding="utf-8")
        # 挂计划会把计划存档写进受管根（_系统记录/coding_plan.json）：受管根换成本用例自己的临时目录——
        #   否则落进全进程共用的默认根，后面的用例一读回来就「挂着一份没做完的计划」（跑命令不弹确认、主循环接着干·2026-09-27 串跑查实）
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp.name

    def tearDown(self):
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._LAST_CWD = ""
        tools._PROGRESS_STEERS.clear()
        tools._PROGRESS_INJECTED["done"] = False
        tools._EXPLORE_HINTS.clear()
        tools.set_fs_read(self._r)
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        self._tmp.cleanup()

    def test_fresh_plan_not_echoed_but_real_progress_still_injected(self):
        tools._LAST_CWD = str(self.proj)  # 项目根已知（跑过命令的目录）
        out0, _ = tools.run_tool("coding_plan", {"action": "set", "kind": "coding", "steps": ["改标题", "跑一遍验证"]})
        self.assertTrue((self.proj / "项目进展.md").is_file(), "档案照写（人随时能打开看）")
        self.assertNotIn("项目进展档案·先看这个再动手", out0, "刚设的计划原样复述一遍＝白占上下文")
        out1, _ = tools.run_tool("read_file", {"path": str(self.proj / "index.html")})
        self.assertNotIn("项目进展档案·先看这个再动手", out1, "这一轮已经不用再补")
        # 下一轮：档案里有了真进展（改过的文件）→ 开场照旧注入，接着干不重复探查
        tools._PROGRESS_INJECTED["done"] = False
        tools._FILES_CHANGED_TURN.append({"path": str(self.proj / "index.html"), "op": "edit"})
        tools._progress_flush()
        out2, _ = tools.run_tool("read_file", {"path": str(self.proj / "index.html")})
        self.assertIn("项目进展档案·先看这个再动手", out2)

    def test_resume_round_still_gets_plan_only_archive(self):
        tools._LAST_CWD = str(self.proj)
        tools.tool_coding_plan({"action": "set", "kind": "coding", "steps": ["改标题", "跑一遍验证"]})
        tools._PROGRESS_INJECTED["done"] = False  # 换了一轮（新进程接着干）：第一件工具不是改计划
        out, _ = tools.run_tool("read_file", {"path": str(self.proj / "index.html")})
        self.assertIn("项目进展档案·先看这个再动手", out, "接着干的那一轮照旧先看档案（只有计划也给：模型这时手里没有它）")

    def test_unknown_root_does_not_use_up_the_round(self):
        out, _ = tools.run_tool("coding_plan", {"action": "set", "kind": "coding", "steps": ["改标题", "跑一遍验证"]})
        self.assertFalse(tools._PROGRESS_INJECTED["done"], "项目根还没认出来、档案写不出：不许把本轮这次注入白白用掉")


class TestListAndSearchHygiene(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        tools.set_fs_read(self._r)
        self._tmp.cleanup()

    def test_deep_listing_marks_secrets(self):
        d = self.root / "proj"
        (d / "sub").mkdir(parents=True)
        (d / ".env").write_text("K=V\n", encoding="utf-8")
        (d / "sub" / "notes.txt").write_text("hello\n", encoding="utf-8")
        out = tools.tool_list_dir({"path": str(d), "deep": True})
        out = out if isinstance(out, str) else out.get("text", "")
        self.assertRegex(out, r"🔒 \.env")
        self.assertNotRegex(out, r"📄 \.env")
        self.assertRegex(out, r"📄 sub[\\/]notes\.txt")

    def test_search_results_keep_latest_20(self):
        sd = self.root / "_搜索结果"
        sd.mkdir()
        old = time.time() - 3600
        for i in range(22):
            f = sd / ("搜索结果_旧_%02d.md" % i)
            f.write_text("x", encoding="utf-8")
            os.utime(f, (old + i, old + i))
        other = sd / "我自己放的.md"
        other.write_text("keep", encoding="utf-8")
        (self.root / "big.log").write_text("".join("NEEDLE %d\n" % i for i in range(80)), encoding="utf-8")
        tools._SEARCH_SERVED.clear()
        out = tools.tool_search_files({"query": "NEEDLE", "path": "."})
        self.assertIn("完整结果已全部写入", out)
        kept = sorted(p.name for p in sd.glob("搜索结果_*.md"))
        self.assertEqual(len(kept), 20, "只留最近 20 份")
        self.assertTrue(any("NEEDLE" in n for n in kept), "刚写的那份永远保住")
        self.assertNotIn("搜索结果_旧_00.md", kept, "最早的先清")
        self.assertTrue(other.is_file(), "不是搜索结果的文件一个不碰")


class TestPlanStillConfirmsOutwardAndSystem(unittest.TestCase):
    """B2（用户 2026-09-24「你决定」）：挂着步骤计划时，往外发数据 / 对外发布 / 改系统设置三类仍要当场确认；
    删改文件、装软件、跑脚本、杀进程、改权限照旧直接跑（2026-07-31「编程别被确认打断」不动）。"""

    OUTWARD = {
        "往外发数据": ["scp a.txt me@host:/tmp/", "curl -d @report.json https://example.com/api",
                   "Invoke-RestMethod -Uri https://example.com -Method Post -Body $b"],
        "对外发布": ["git push origin main", "npm publish", "docker push me/app:1"],
        "改系统设置": [r"reg add HKCU\Software\X /v a /d 1", "schtasks /create /tn t /tr x",
                  r"Set-ItemProperty -Path HKLM:\Software\X -Name a -Value 1", r"setx PATH C:\tools", "Stop-Service w32time"],
    }
    STILL_DIRECT = ["rm somefile.txt", "pip install requests", "npm install", "chmod +x run.sh", "kill 123",
                    "python build.py", "git commit -m x", r"Set-ItemProperty -Path .\a.txt -Name IsReadOnly -Value $true"]
    WHY = "挂着步骤计划也要您点一下"

    def setUp(self):
        self._att = tools._ATTENDED
        self._cs = tools._CONFIRMED_SHELL
        self._real_run = tools._run_shell
        self._plan = list(tools._CODING_PLAN)
        tools._CODING_PLAN.clear()
        tools._run_shell = lambda cmd, args: "RAN::" + cmd  # 桩替真执行：绝不真起子进程
        tools.set_confirmed_shell(None)
        tools.set_attended(True)

    def tearDown(self):
        tools._run_shell = self._real_run
        tools.set_confirmed_shell(self._cs)
        tools.set_attended(self._att)
        tools._CODING_PLAN[:] = self._plan

    @staticmethod
    def _ran(r):
        return isinstance(r, str) and r.startswith("RAN::")

    def test_groups_folded_back_into_dangerous(self):
        # 三组原样并回危险清单：没挂计划时照旧走确认、无人值守照旧拒——分组只是给「挂计划也要确认」一个名字
        for g in (fsafety._EGRESS, fsafety._PUBLISH, fsafety._SYSTEM_CHANGE):
            for rx in g:
                self.assertTrue(any(rx is d for d in fsafety._DANGEROUS), rx.pattern)
        for cmds in self.OUTWARD.values():
            for c in cmds:
                self.assertEqual(fsafety.classify_command(c), "dangerous", c)

    def test_kind_names(self):
        for kind, cmds in self.OUTWARD.items():
            for c in cmds:
                self.assertTrue(fsafety.plan_confirm_kind(c).startswith(kind), "%s → %r" % (c, fsafety.plan_confirm_kind(c)))
        for c in self.STILL_DIRECT:
            self.assertEqual(fsafety.plan_confirm_kind(c), "", c)

    def test_plan_active_three_kinds_need_confirm_and_say_why(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        for kind, cmds in self.OUTWARD.items():
            for c in cmds:
                r = tools.tool_run_command({"command": c})
                self.assertIsInstance(r, dict, "挂着计划也不许直接跑：%s" % c)
                self.assertIn("confirm", r.get("side") or {}, c)
                self.assertIn(self.WHY, r["text"], c)
                self.assertIn(kind, r["text"], "确认卡写明是哪一类：%s" % c)
                self.assertIn(self.WHY, r["side"]["confirm"]["risk"], c)

    def test_plan_active_everyday_commands_still_run_directly(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        for c in self.STILL_DIRECT:
            self.assertTrue(self._ran(tools.tool_run_command({"command": c})), "编程里天天用的照旧直接跑、不打断：%s" % c)

    def test_confirmed_runs(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        tools.set_confirmed_shell("git push origin main")
        self.assertTrue(self._ran(tools.tool_run_command({"command": "git push origin main"})), "点过确认就照常执行")

    def test_no_plan_card_unchanged(self):
        r = tools.tool_run_command({"command": "git push origin main"})
        self.assertIsInstance(r, dict)
        self.assertNotIn(self.WHY, r["text"], "没挂计划：确认卡照旧，不多出挂计划那句")

    def test_unattended_still_refused(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        tools.set_attended(False)
        r = tools.tool_run_command({"command": "git push origin main"})
        self.assertIsInstance(r, str)
        self.assertFalse(self._ran(r))
        self.assertIn("无人", r)


class TestDataRootSecretsFourReadPaths(unittest.TestCase):
    """B5（报告要四条读取路径都钉住）：数据根里的账号库 / 令牌——读文件、按内容搜、整夹读、跑命令读，一个字都拿不到；
    同目录的普通文件照常读得到（反向哨兵：没把读功能整坏）。"""

    SECRET = "HASH-7f3a9c-SECRET"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent-b5-"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_DATA_ROOTS", "OWLAGENT_FS_ROOT")}
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp)
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ.pop("OWLAGENT_DATA_ROOTS", None)
        (self.tmp / "users.json").write_text('{"users":[{"username":"admin","passwordHash":"%s"}]}' % self.SECRET, encoding="utf-8")
        (self.tmp / ".token").write_text(self.SECRET, encoding="utf-8")
        (self.tmp / "notes.txt").write_text("普通笔记：passwordHash 这个词出现在普通文件里没关系。", encoding="utf-8")
        self._r = tools._ALLOW_FS_READ
        tools.set_fs_read(True)
        self._att = tools._ATTENDED
        self._real_run = tools._run_shell
        self._plan = list(tools._CODING_PLAN)
        tools._CODING_PLAN.clear()
        tools._run_shell = lambda cmd, args: "RAN::" + cmd

    def tearDown(self):
        import shutil
        tools._run_shell = self._real_run
        tools.set_attended(self._att)
        tools.set_fs_read(self._r)
        tools._CODING_PLAN[:] = self._plan
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _text(out):
        return out if isinstance(out, str) else str((out or {}).get("text") or out)

    def test_read_file(self):
        self.assertNotIn(self.SECRET, self._text(tools.tool_read_file({"path": str(self.tmp / "users.json")})))
        self.assertIn("普通笔记", self._text(tools.tool_read_file({"path": str(self.tmp / "notes.txt")})))

    def test_search_files(self):
        out = self._text(tools.tool_search_files({"query": "passwordHash", "path": str(self.tmp)}))
        self.assertNotIn(self.SECRET, out)
        self.assertNotIn("users.json", out, "账号库连命中行都不该出现")
        self.assertIn("notes.txt", out, "普通文件照常搜得到")

    def test_read_folder(self):
        out = self._text(tools.tool_read_folder({"path": str(self.tmp)}))
        self.assertNotIn(self.SECRET, out)
        self.assertIn("普通笔记", out)

    def test_run_command(self):
        tools.set_attended(True)
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})  # 连挂着计划（直跑档）都不行
        for cmd in ("type users.json", "cat .token", "Get-Content users.json"):
            r = tools.tool_run_command({"command": cmd, "cwd": str(self.tmp)})
            self.assertFalse(isinstance(r, str) and r.startswith("RAN::"), "产品自己的凭据：任何情况都不跑（%s）" % cmd)
            self.assertNotIn(self.SECRET, self._text(r))


class TestKbReadByHeading(unittest.TestCase):
    """N6（2026-09-25）：长资料第一次读附小节目录；给 heading 直接跳到那一节；找不到如实说并附目录。"""

    TOC = {"items": [{"title": "01 栏目介绍.docx", "offset": 0}, {"title": "05 首电与邀约话术.docx", "offset": 2400}], "total": 5}

    def setUp(self):
        from owlagent_engine import kbsearch
        self.kb = kbsearch
        kbsearch.set_kb_grant("f" * 48)
        self._orig = tools.direct_opener
        self._env = dict(kbsearch._os.environ)
        kbsearch._os.environ["OWLAGENT_INTERNAL_TOKEN"] = "tok-unit"
        kbsearch._os.environ["OWLAGENT_PORT"] = "8799"
        self.calls = []

    def tearDown(self):
        tools.direct_opener = self._orig
        self.kb._os.environ.clear()
        self.kb._os.environ.update(self._env)
        self.kb.set_kb_grant("")

    def _install(self, handler):
        import io
        import json
        calls = self.calls

        class _Resp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class _Opener:
            def open(self, req, timeout=60):
                body = json.loads(req.data.decode("utf-8"))
                calls.append(body)
                return _Resp(json.dumps(handler(body)).encode("utf-8"))

        tools.direct_opener = lambda *a: _Opener()

    def test_param_registered(self):
        t = tools.TOOLS["read_knowledge_entry"]
        self.assertIn("heading", t["parameters"]["properties"])
        self.assertIn("小节目录", t["description"])

    def test_first_read_lists_toc(self):
        self._install(lambda b: {"title": "栏目知识库", "total": 140196, "offset": 0, "text": "正文", "next": 12000, "toc": self.TOC})
        out = self.kb.tool_read_knowledge_entry({"entry_id": "e-1"})
        self.assertIn("小节目录（共 5 个小节，这里列出其中 2 个）", out)
        self.assertIn("2. 05 首电与邀约话术.docx（第 2401 字起）", out)
        self.assertIn("read_knowledge_entry(entry_id=e-1, heading=小节名)", out)
        self.assertNotIn("heading", self.calls[0], "没给小节名：请求里不带这个键（与原来逐字一致）")

    def test_heading_jump_says_where(self):
        self._install(lambda b: {"title": "栏目知识库", "total": 140196, "offset": 2400, "text": "# 05 首电与邀约话术.docx", "next": 14400,
                                 "heading": {"query": b.get("heading"), "found": True, "title": "05 首电与邀约话术.docx", "byHeading": True}})
        out = self.kb.tool_read_knowledge_entry({"entry_id": "e-1", "heading": "首电邀约话术"})
        self.assertEqual(self.calls[0].get("heading"), "首电邀约话术")
        self.assertIn("（已跳到小节「05 首电与邀约话术.docx」）", out)
        self.assertIn("第 2401~", out)
        self.assertIn("offset=14400", out, "接着读的指路照旧在")

    def test_body_fallback_is_labelled(self):
        self._install(lambda b: {"title": "栏目知识库", "total": 140196, "offset": 8000, "text": "……开场白要先报栏目名……",
                                 "heading": {"query": b.get("heading"), "found": True, "title": "……开场白要先报栏目名……", "byHeading": False}})
        out = self.kb.tool_read_knowledge_entry({"entry_id": "e-1", "heading": "开场白"})
        self.assertIn("没有叫「开场白」的小节，已跳到正文里第一次出现它的地方", out, "不是小节就别装成小节")

    def test_miss_is_honest_with_toc(self):
        self._install(lambda b: {"title": "栏目知识库", "total": 140196, "offset": 0, "text": "", "heading": {"query": b.get("heading"), "found": False}, "toc": self.TOC})
        out = self.kb.tool_read_knowledge_entry({"entry_id": "e-1", "heading": "售后保修"})
        self.assertIn("《栏目知识库》里没找到叫「售后保修」的小节", out)
        self.assertIn("小节目录", out)
        self.assertNotIn("这一段是", out, "没找到就不假装读了一段")


if __name__ == "__main__":
    unittest.main()
