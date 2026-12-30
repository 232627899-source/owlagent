# -*- coding: utf-8 -*-
"""第二轮自检方案（2026-09-23）的门禁——每条都是 OwlAgent 自己测自己时抓到、核实属实后修的：
  B1 改文件回执点名的备份位置真实存在（「版本备份/名字」，不再只报文件名、同级找不到）；
  B5 密钥 / 凭据四条读路都拦得住（读文件 / 搜索 / 整夹读 / 跑命令），列目录只标🔒不藏名，跑命令点名产品自己的凭据任何时候都不跑，
     点名别的敏感文件（项目里的 .env）挂着计划也要确认，字面带 credential 但没有这个文件的命令不误伤；
  A3 夹着零星 NUL 的正经文本（当天日志）不再整份当二进制，真二进制照旧拦；
  A6 读网页认出拦截 / 人机验证页：首行标明不是正文、原文照附、不记进「抓过就跳过」的台账；正常长文不误报；
  A7 浏览器报错去掉终端控制符和 Call log 长日志，常见错误码配一句人话；
  A5 试运行也核对能力：只支持图生 3D 的模型没图、没配模型、没图可改、线索模块没启用——当场说真调会被拒；
  B2 跑命令的说明书与实际规则一致（挂着计划直接跑 / 没挂先确认 / 无人值守不跑），python -c、node -e、powershell -c 按说明书走；
  B3 计划存档与办公任务的进展档案收进「_系统记录」（旧位置照认、原样搬家），编程任务的进展档案照旧在项目根；
  B4 搜索结果不多就整行原样回在回执里、不另存文件（复搜原样再给），多了照旧全量落盘；
  D1 「可以用 edit_file 按行号 / 按符号改」每轮只提一次，下一轮再提。
全程离线：跑命令的真执行、读网页的网络 opener、浏览器后端都用桩替掉；密钥文件全是临时目录里的假文件。
"""
import os
import re
import shutil
import tempfile
import unittest
import urllib.error
import zlib
from pathlib import Path

from owlagent_engine import tools
from owlagent_engine import fsafety, roundreset

FAKE = "FAKE-SECRET-VALUE-7788"


class _Isolated(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="owl-selfcheck2-"))
        self.app = self.root / "_app"
        self.app.mkdir()
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA", "OWLAGENT_DATA_ROOTS")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.app)
        os.environ.pop("OWLAGENT_DATA_ROOTS", None)
        self._saved = {k: getattr(tools, k) for k in ("_ATTENDED", "_CONFIRMED_SHELL", "_run_shell", "_LAST_CWD", "_PLAN_KIND",
                                                        "_PLAN_LOADED", "_ALLOW_FS_READ")}
        self._plan = list(tools._CODING_PLAN)
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._SEARCH_SERVED.clear()
        tools._READ_SERVED.clear()
        tools._LAST_CWD = ""
        tools._LAST_CWD_BY_ROOT.clear()
        tools._run_shell = lambda cmd, args: "RAN::" + cmd
        tools.set_confirmed_shell(None)
        tools.set_attended(True)
        tools.set_fs_read(True)

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(tools, k, v)
        tools._CODING_PLAN[:] = self._plan
        tools._FILES_CHANGED_TURN.clear()
        tools._SEARCH_SERVED.clear()
        tools._READ_SERVED.clear()
        tools._LAST_CWD_BY_ROOT.clear()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.root, ignore_errors=True)

    @staticmethod
    def _text(r):
        return r["text"] if isinstance(r, dict) else r


# ---------------------------------------------------------------- B1
class TestBackupReceiptPathExists(_Isolated):
    def _named_backups(self, receipt, folder):
        names = [m for m in re.findall(r"「([^」]+)」", receipt) if "备份" in m and "/" in m]
        self.assertTrue(names, "回执要点名备份放在哪：%s" % receipt)
        for n in names:
            self.assertTrue((folder / n).exists(), "回执说留在「%s」，那里就必须真有这个文件" % n)

    def test_write_edit_and_at_lines_receipts(self):
        w = tools.TOOLS["write_file"]["execute"]
        e = tools.TOOLS["edit_file"]["execute"]
        f = self.root / "探针.md"
        w({"path": "探针.md", "content": "第一行\n第二行\n第三行\n"})
        self._named_backups(self._text(w({"path": "探针.md", "content": "第一行\n第二行 改\n第三行\n"})), self.root)
        self._named_backups(self._text(e({"path": "探针.md", "old": "第二行 改", "new": "第二行 再改"})), self.root)
        self._named_backups(self._text(e({"path": "探针.md", "at_lines": "3-3", "new": "第三行 按行号改"})), self.root)
        self.assertIn("按行号改", f.read_text(encoding="utf-8"))


# ---------------------------------------------------------------- B5
class TestSecretFilesFourReadPaths(_Isolated):
    SECRETS = (".token", ".vault-key", "initial-admin-password.txt", "browser-internal-token", "users.json")

    def setUp(self):
        super().setUp()
        for n in self.SECRETS:
            (self.app / n).write_text(FAKE + "\n", encoding="utf-8")
        (self.app / "notes.txt").write_text("普通笔记\n", encoding="utf-8")

    def test_read_file_refuses(self):
        for n in self.SECRETS:
            out = self._text(tools.tool_read_file({"path": str(self.app / n)}))
            self.assertNotIn(FAKE, out, n)

    def test_search_files_never_hits(self):
        out = self._text(tools.tool_search_files({"query": FAKE, "path": str(self.app)}))
        self.assertNotIn(FAKE + "\n", out)
        self.assertIn("没搜到", out)

    def test_read_folder_skips(self):
        out = self._text(tools.tool_read_folder({"path": str(self.app)}))
        self.assertNotIn(FAKE, out)
        self.assertIn("普通笔记", out)

    def test_run_command_refuses_product_secrets_even_in_plan_and_confirmed(self):
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        for n in self.SECRETS:
            cmd = 'type "%s"' % (self.app / n)
            tools.set_confirmed_shell(cmd)
            out = tools.tool_run_command({"command": cmd})
            self.assertIsInstance(out, str, n)
            self.assertFalse(out.startswith("RAN::"), "产品自己的凭据：挂着计划、确认过也不跑（%s）" % n)
            self.assertIn("凭据", out)
        # 通配、cd 进去再读，同样认得出
        for cmd in ('type "%s"' % (self.app / "*.token"), 'cd "%s" && type .vault-key' % self.app):
            self.assertFalse(str(tools.tool_run_command({"command": cmd})).startswith("RAN::"), cmd)

    def test_list_dir_marks_but_does_not_hide(self):
        out = tools.tool_list_dir({"path": str(self.app)})
        for n in self.SECRETS:
            self.assertIn("🔒 %s" % n, out, "名字照列、标明受保护：%s" % n)
        self.assertIn("📄 notes.txt", out)
        self.assertNotIn("🔒 notes.txt", out)


class TestRunCommandSecretGuardOutsideDataRoot(_Isolated):
    def setUp(self):
        super().setUp()
        (self.root / "proj").mkdir()
        (self.root / "proj" / ".env").write_text("API_KEY=" + FAKE + "\n", encoding="utf-8")
        (self.root / "proj" / "readme.txt").write_text("hello\n", encoding="utf-8")
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})

    def test_env_in_plan_needs_confirm(self):
        r = tools.tool_run_command({"command": "type .env", "cwd": "proj"})
        self.assertIsInstance(r, dict, "项目里的 .env：挂着计划也不再免确认直跑")
        self.assertIn("confirm", r["side"])
        self.assertIn("凭据", r["text"])
        self.assertIn("凭据", r["side"]["confirm"]["risk"])

    def test_env_confirmed_runs_and_unattended_refuses(self):
        tools.set_confirmed_shell("type .env")
        self.assertEqual(tools.tool_run_command({"command": "type .env", "cwd": "proj"}), "RAN::type .env", "用户确认过就照跑（能力不减）")
        tools.set_confirmed_shell(None)
        tools.set_attended(False)
        r = tools.tool_run_command({"command": "type .env", "cwd": "proj"})
        self.assertIsInstance(r, str)
        self.assertIn("无人", r)

    def test_no_false_positive(self):
        for cmd in ("git config credential.helper", "type readme.txt", "python -c \"print('credential')\""):
            self.assertEqual(tools.tool_run_command({"command": cmd, "cwd": "proj"}), "RAN::" + cmd, cmd)


# ---------------------------------------------------------------- A3
class TestSparseNulTextIsText(_Isolated):
    LOG = ("2026-09-23T10:00:00Z [INFO] (app) 正常的一行日志\n" * 40
           + "2026-09-23T10:00:01Z [WARN] (dingtalk) 建连失败 \x1f\x8b\x08\x00\x00\x00\x00\x00 不是合法 JSON\n"
           + "2026-09-23T10:00:02Z [INFO] (app) NEEDLE_LOG 之后照常\n" * 5)

    def test_sniff(self):
        self.assertFalse(tools._looks_binary(self.LOG.encode("utf-8")), "零星 NUL 的 UTF-8 文本是文本")
        self.assertTrue(tools._looks_binary(zlib.compress(os.urandom(20000))), "压缩数据是二进制")
        self.assertTrue(tools._looks_binary(b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff\x00\x00" * 200), "NUL 多的是二进制")
        self.assertFalse(tools._looks_binary("中文文本".encode("utf-16")), "UTF-16 文本照旧是文本")

    def test_read_and_search_today_log(self):
        (self.root / "app-2026-09-23.log").write_bytes(self.LOG.encode("utf-8"))
        out = self._text(tools.tool_read_file({"path": "app-2026-09-23.log"}))
        self.assertNotIn("二进制", out)
        self.assertIn("NEEDLE_LOG", out)
        out2 = self._text(tools.tool_read_file({"path": "app-2026-09-23.log", "lines": "41-42"}))
        self.assertIn("建连失败", out2)
        found = self._text(tools.tool_search_files({"query": "NEEDLE_LOG", "path": "."}))
        self.assertIn("共命中 1 个文件", found)


# ---------------------------------------------------------------- A6
class _Resp:
    def __init__(self, body, ctype="text/html; charset=utf-8"):
        self._b = body.encode("utf-8")
        self.headers = {"Content-Type": ctype}

    def read(self, n=-1):
        return self._b if n is None or n < 0 else self._b[:n]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _Opener:
    def __init__(self, body=None, err=None):
        self.body, self.err = body, err

    def open(self, req, timeout=None):
        if self.err:
            raise self.err
        return _Resp(self.body)


CF_BLOCK = ("<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>"
            "<div id='cf-error-details'><h1>Sorry, you have been blocked</h1><h2>You are unable to access example.org</h2>"
            "<p>Cloudflare Ray ID: 8c1f2a3b4c5d6e7f</p></div></body></html>")


class TestWebFetchBlockPage(_Isolated):
    def setUp(self):
        super().setUp()
        self._opener, self._safe = tools._safe_web_opener, tools.is_safe_url
        tools.is_safe_url = lambda u: True

    def tearDown(self):
        tools._safe_web_opener, tools.is_safe_url = self._opener, self._safe
        super().tearDown()

    def test_block_page_marked_and_not_ledgered(self):
        tools._safe_web_opener = lambda url: _Opener(CF_BLOCK)
        out = tools.tool_web_fetch({"url": "https://example.org/post-1"})
        self.assertTrue(out.startswith("【抓取被拦截·不是正文】"), out[:80])
        self.assertIn("Cloudflare", out)
        self.assertIn("Sorry, you have been blocked", out, "原文照附、一字不丢")
        again = tools.tool_web_fetch({"url": "https://example.org/post-1"})
        self.assertNotIn("之前已经抓过了", again, "拦截页不算抓成：换办法再来时不会被当成已抓过")

    def test_captcha_page_marked(self):
        tools._safe_web_opener = lambda url: _Opener("<html><body><h1>请完成安全验证</h1><div class='g-recaptcha'></div></body></html>")
        self.assertTrue(tools.tool_web_fetch({"url": "https://example.org/c"}).startswith("【抓取被拦截·不是正文】"))

    def test_normal_long_article_not_flagged(self):
        body = "<html><body><article>" + "".join(
            "<p>第 %d 段：本文讲人机验证与验证码的原理，登录后查看的设计也会谈到。</p>" % i for i in range(200)) + "</article></body></html>"
        tools._safe_web_opener = lambda url: _Opener(body)
        out = tools.tool_web_fetch({"url": "https://example.org/article"})
        self.assertNotIn("抓取被拦截", out, "正常长文顺带提到这些词，绝不误报")

    def test_http_403_gets_guard_hint(self):
        err = urllib.error.HTTPError("https://example.org/x", 403, "Forbidden", {}, None)
        tools._safe_web_opener = lambda url: _Opener(err=err)
        out = tools.tool_web_fetch({"url": "https://example.org/x"})
        self.assertIn("抓取失败", out)
        self.assertIn("访问防护", out)


# ---------------------------------------------------------------- A7
class TestBrowserErrorText(unittest.TestCase):
    RAW = ("page.goto: net::ERR_NAME_NOT_RESOLVED at https://no-such.example/\nCall log:\n"
           "  \x1b[2m- navigating to \"https://no-such.example/\", waiting until \"load\"\x1b[22m\n")

    def test_clean_and_humanized(self):
        from owlagent_engine import browser
        out = browser._browser_err_text(self.RAW)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("[2m", out)
        self.assertNotIn("Call log", out)
        self.assertIn("域名解析不了", out)
        self.assertIn("ERR_NAME_NOT_RESOLVED", out, "原始第一句仍附在后面（排查用）")
        self.assertEqual(browser._browser_err_text("[2mstrange[22m"), "strange")

    def test_tool_receipt_keeps_failure_prefix(self):
        import io
        import json
        from owlagent_engine import browser  # noqa: F401  确保族已加载
        saved_env = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        saved_direct = tools.direct_opener
        body = json.dumps({"error": self.RAW}).encode("utf-8")

        class _Boom:
            def open(self, req, timeout=None):
                raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, io.BytesIO(body))

        try:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
            tools.direct_opener = lambda: _Boom()
            out = tools.tool_browser({"action": "open", "url": "https://no-such.example/"})
        finally:
            tools.direct_opener = saved_direct
            if saved_env is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = saved_env
        self.assertTrue(out.startswith("操控浏览器失败"), "连败熔断靠这个前缀记账，不能丢")
        self.assertNotIn("\x1b", out)
        self.assertNotIn("Call log", out)
        self.assertIn("域名解析不了", out)


# ---------------------------------------------------------------- A5
class TestDryRunCapability(unittest.TestCase):
    KEYS = ("_IMAGE_GEN", "_THREED_GEN", "_VIDEO_GEN", "_VIDEO_SOURCE", "_BIGDATA_CTX", "_MUSIC_GEN", "_SPEECH_GEN")

    def setUp(self):
        self._saved = {k: getattr(tools, k) for k in self.KEYS}
        self._conv = list(tools._CONV_IMAGES)
        self._srcs = list(tools._VIDEO_SOURCES)
        tools._CONV_IMAGES[:] = []
        tools._VIDEO_SOURCES[:] = []
        tools._VIDEO_SOURCE = None

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(tools, k, v)
        tools._CONV_IMAGES[:] = self._conv
        tools._VIDEO_SOURCES[:] = self._srcs

    def _dry(self, name, args):
        out = tools.run_tool(name, dict(args, dry_run=True))
        return out[0] if isinstance(out, tuple) else out

    def test_3d_image_only_model_without_image(self):
        tools._THREED_GEN = {"type": "volc", "model": "doubao-seed3d-1-0", "apiKey": "k", "baseURL": "https://x.invalid"}
        out = self._dry("make_3d", {"prompt": "一把北欧风椅子"})
        self.assertIn("真调会被当场拒掉", out)
        self.assertIn("只支持拿图片做 3D", out)
        self.assertNotIn("参数和能力都核过了", out)

    def test_3d_text_capable_model_ok(self):
        tools._THREED_GEN = {"type": "volc", "model": "hyper3d-gen2", "apiKey": "k", "baseURL": "https://x.invalid"}
        out = self._dry("make_3d", {"prompt": "一把北欧风椅子"})
        self.assertIn("参数和能力都核过了", out)
        self.assertIn("去掉 dry_run 再调一次", out)
        self.assertIn("要真调时才知道", out, "试运行不联网：密钥与余额如实说没验")

    def test_no_model_and_nothing_to_edit(self):
        from owlagent_engine import mediatools  # 没配模型时派发层先把工具挡掉了；试运行本身也得说对（直接调）
        tools._IMAGE_GEN = None
        self.assertIn("还没配生图模型", mediatools.paid_dry_run("make_image", {"prompt": "猫"}))
        tools._IMAGE_GEN = {"type": "openai", "model": "gpt-image-1", "apiKey": "k", "baseURL": "https://x.invalid"}
        self.assertIn("没有可改的图", self._dry("edit_image", {"prompt": "背景换蓝色"}))

    def test_kp_not_enabled_and_short_video_prompt(self):
        from owlagent_engine import mediatools
        tools._BIGDATA_CTX = None
        self.assertIn("精准线索还没配置", mediatools.paid_dry_run("find_kp_contacts", {"company": "甲公司"}))
        tools._VIDEO_GEN = {"type": "volc", "model": "doubao-seedance-2-5", "apiKey": "k", "baseURL": "https://x.invalid"}
        out = self._dry("make_video", {"prompt": "测试"})
        self.assertIn("描述只有 2 个字", out)
        self.assertIn("参数和能力都核过了", out, "短只是提醒，不算拦")


# ---------------------------------------------------------------- B2
class TestRunCommandDescriptionMatchesPolicy(_Isolated):
    CODE_CMDS = ('python -c "print(1+1)"', 'node -e "console.log(1)"', 'powershell -c "Get-Date"')

    def test_description_states_real_policy(self):
        desc = tools.TOOLS["run_command"]["description"]
        for frag in ("挂着任务计划", "直接执行", "弹确认卡", "无人值守", "`python -c`", "`node -e`", "`powershell -c`"):
            self.assertIn(frag, desc)
        self.assertNotIn("暂不会执行", desc, "旧说法与实际不符（挂着计划时会直接执行）")

    def test_behaviour_matches_description(self):
        for cmd in self.CODE_CMDS:
            r = tools.tool_run_command({"command": cmd})
            self.assertIsInstance(r, dict, "没挂计划：先确认（%s）" % cmd)
            self.assertIn("confirm", r["side"])
        tools._CODING_PLAN.append({"text": "改代码", "status": "doing"})
        for cmd in self.CODE_CMDS:
            self.assertEqual(tools.tool_run_command({"command": cmd}), "RAN::" + cmd, "挂着计划：直接执行（%s）" % cmd)
        tools.set_attended(False)
        for cmd in self.CODE_CMDS:
            self.assertIn("无人", tools.tool_run_command({"command": cmd}), "无人值守：不执行（%s）" % cmd)


# ---------------------------------------------------------------- B3
class TestSystemRecordFolder(_Isolated):
    def test_plan_saved_into_system_folder(self):
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        self.assertTrue((self.root / fsafety.SYSTEM_RECORD_DIR / "coding_plan.json").is_file())
        self.assertFalse((self.root / "coding_plan.json").exists(), "工作区根不再放计划存档")
        listing = tools.tool_list_dir({"path": "."})
        self.assertNotIn("coding_plan.json", listing)
        self.assertNotIn("📁 _系统记录/", listing)

    def test_legacy_plan_is_read_and_moved(self):
        import json
        (self.root / "coding_plan.json").write_text(json.dumps(
            {"steps": [{"text": "旧计划的一步", "status": "doing", "note": ""}, {"text": "第二步", "status": "pending", "note": ""}],
             "set_at": 1.0, "kind": "office"}, ensure_ascii=False), encoding="utf-8")
        tools._PLAN_LOADED = False
        tools._plan_load_once()
        self.assertEqual(tools._CODING_PLAN[0]["text"], "旧计划的一步", "旧位置的存档照样续得上")
        self.assertFalse((self.root / "coding_plan.json").exists())
        self.assertTrue((self.root / fsafety.SYSTEM_RECORD_DIR / "coding_plan.json").is_file(), "原样搬进系统记录夹")

    def test_office_progress_goes_to_system_folder_coding_stays_in_project(self):
        docs = self.root / "资料"
        docs.mkdir()
        (docs / "a.md").write_text("x", encoding="utf-8")
        tools.tool_coding_plan({"action": "set", "steps": ["归集资料", "生成 Word 册子"], "kind": "office"})
        tools._FILES_CHANGED_TURN.append({"path": str(docs / "a.md"), "op": "edit"})
        tools._progress_flush()
        self.assertFalse((docs / "项目进展.md").exists(), "办公任务不往用户的资料夹里写进展档案")
        pf = self.root / fsafety.SYSTEM_RECORD_DIR / "项目进展.md"
        self.assertTrue(pf.is_file())
        self.assertIn("接着做", pf.read_text(encoding="utf-8"))
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        game = self.root / "game"
        game.mkdir()
        (game / "index.html").write_text("<html></html>", encoding="utf-8")
        tools.tool_coding_plan({"action": "set", "steps": ["写游戏代码", "跑验证"], "kind": "coding"})
        tools._FILES_CHANGED_TURN.append({"path": str(game / "index.html"), "op": "edit"})
        tools._progress_flush()
        self.assertTrue((game / "项目进展.md").is_file(), "编程任务的进展档案照旧在项目根（人和 AI 都看）")


# ---------------------------------------------------------------- B4
class TestSmallSearchInline(_Isolated):
    def test_small_result_inline_full_lines_no_file(self):
        long_line = "开头 NEEDLE_B4 " + "长" * 300 + " 结尾"
        (self.root / "a.md").write_text("无关\n" + long_line + "\n", encoding="utf-8")
        out = self._text(tools.tool_search_files({"query": "NEEDLE_B4", "path": "."}))
        self.assertIn("没另存文件", out)
        self.assertIn(long_line, out, "整行原样给出，一字不截")
        self.assertFalse(list((self.root / fsafety.SEARCH_RESULTS_DIR).glob("*.md")) if (self.root / fsafety.SEARCH_RESULTS_DIR).exists() else [])
        again = self._text(tools.tool_search_files({"query": "NEEDLE_B4", "path": "."}))
        self.assertIn("刚在这个目录完整搜过一遍", again)
        self.assertIn(long_line, again, "复搜短路原样再给一次")

    def test_large_result_still_saved_in_full(self):
        (self.root / "big.md").write_text("".join("第 %d 行 NEEDLE_B4\n" % i for i in range(80)), encoding="utf-8")
        out = self._text(tools.tool_search_files({"query": "NEEDLE_B4", "path": "."}))
        self.assertIn("完整结果已全部写入", out)
        files = list((self.root / fsafety.SEARCH_RESULTS_DIR).glob("*.md"))
        self.assertEqual(len(files), 1)
        self.assertIn("第 79 行 NEEDLE_B4", files[0].read_text(encoding="utf-8"))


# ---------------------------------------------------------------- D1
class TestEditHintOncePerRound(_Isolated):
    HINT = "edit_file 的 at_lines"

    def test_hint_once_then_again_next_round(self):
        from owlagent_engine import fileread
        fileread._EDIT_HINT_SHOWN.update({"lines": False, "symbol": False})
        (self.root / "f.txt").write_text("".join("第 %d 行\n" % i for i in range(1, 30)), encoding="utf-8")
        first = self._text(tools.tool_read_file({"path": "f.txt", "lines": "1-3"}))
        second = self._text(tools.tool_read_file({"path": "f.txt", "lines": "4-6"}))
        self.assertIn(self.HINT, first)
        self.assertIn("行号已带上", second, "说明本段带了行号这句照留")
        self.assertNotIn(self.HINT, second, "同一轮第二次不再重复")
        roundreset.reset_round_state()
        tools.set_fs_read(True)
        third = self._text(tools.tool_read_file({"path": "f.txt", "lines": "7-9"}))
        self.assertIn(self.HINT, third, "新一轮再提一次")


if __name__ == "__main__":
    unittest.main()
