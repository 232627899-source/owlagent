# -*- coding: utf-8 -*-
"""流程用到的密码，记录里不留原文：每种步骤的说明、报错、确认卡，执行结果、运行历史、磁盘上的记录和审计。

· 要不要抹，和「要不要加密存」用同一份名单：声明成凭据的、名字就是密码的、上次就当凭据存的、照着提示填进来的密码。
· 抹的是给人看的记录。交给下一步的文字、写进文件的内容、产物的名字、供复用的成功回执，一个字都不改。
· 旧记录里只把凭据变量的明文值换成 ***，步骤说明、报错、产物名字不动。

步骤执行走真的，只把最底下的工具换成替身。
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import quote, quote_plus

from owlagent_engine import caudit, cmdtools, digest, fsafety, tools
from owlagent_engine.rpa import actions, hide, runner
from tests.test_rpa_resume_secret import NAME, PASSWORD, _approve, _call, _Case, _type_step

LONG = "很长的口令-" * 60


def _step(kind, step_id="s", on_error="abort", **params):
    locator = {"locator": params.pop("locator")} if "locator" in params else {}
    return {"id": step_id, "kind": kind, "risk": "low", "params": params, **locator,
            "success_check": {"not_empty": True}, "on_error": on_error}


class _Real(_Case):
    """步骤真的执行，工具是替身：收到什么参数就照抄进回执，再按 self.side 附带报错、确认卡或产物。"""

    def setUp(self):
        super().setUp()
        self.calls, self.side, self.prefix = [], {}, "已处理："
        for obj, name, value in ((runner, "_nap", lambda s: None), (runner, "PACING_DEFAULT_MS", 0.0), (tools, "_ALLOW_OPERATE_ACT", True),
                                 (actions, "_find_control", lambda *a, **k: (1, 2)), (tools, "run_tool", self.tool)):
            p = mock.patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)

    def tool(self, name, args):
        if args.get("action") == "switch_window":
            return "已切换", {}
        self.calls.append((name, dict(args)))
        said = " ".join(str(v) for v in args.values())
        if isinstance(self.side, Exception):
            raise type(self.side)(self.prefix + said)
        side = json.loads(json.dumps(self.side, ensure_ascii=False).replace("说过的话", json.dumps(said, ensure_ascii=False)[1:-1]))
        return self.prefix + said + "。接着可 read 看结果。", side

    def _execute(self, node, run_tool_fn=None):
        return actions.execute_step(node, run_tool_fn=self.tool)

    def nowhere(self, flow_id, *secrets):
        """与上一份用例同一把尺，另把磁盘只读一遍：这里要核对的步骤多。"""
        result, disk = self.out, self.on_disk()
        shown = self.rpa("runs", id=flow_id, n=20)["data"]
        for secret in secrets or (PASSWORD,):
            for where, text in (("执行结果", result), ("磁盘", disk), ("历史", self.out)):
                self.assertNotIn(secret, text, where)
        return shown

    def run_it(self, flow_id, status="succeeded", **values):
        got = self.rpa("run", id=flow_id, input=values)
        self.assertEqual((got.get("data") or {}).get("status"), status, got)
        return got["data"]

    def flow(self, *steps, **variables):
        return self.make(variables=variables or {"账号": {"type": "text"}}, steps=list(steps))


class TestSameList(_Real):
    """会加密存的变量，回执里一样要抹。"""

    def test_password_declared_as_plain_text(self):
        """面板里新加的变量默认就是文本，密码常常就这样声明着。"""
        fid = self.flow(_type_step("${username}", "u"), _type_step("${password}"), _approve(), _type_step("${username}", "z"),
                        username={"type": "text"}, password={"type": "text"})
        self.pause(fid, username="li", password=PASSWORD)
        steps = self.nowhere(fid)[-1]["steps"]
        self.assertIn("li", steps[0]["detail"], "普通变量照旧写进回执")
        self.assertIn("***", steps[1]["detail"])
        self.resume(fid)
        shown = self.nowhere(fid)
        self.assertEqual([r["input_vars"] for r in shown], [{"username": "li", "password": "***"}] * 2)
        self.assertEqual([a["text"] for _n, a in self.calls], ["li", PASSWORD, "li"], "打进去的还是原文")

    def test_sub_flow_no_longer_declares_it_after_the_pause(self):
        sub = self.st.create({"name": "登录", "variables": {NAME: {"type": "credential"}}, "steps": [_type_step("${账号}")]})["id"]
        typing = {"id": "d", "kind": "desktop.type", "risk": "low", "params": {"value": "${%s}" % NAME}, "locator": {"nearby_text": "口令"},
                  "success_check": {"not_empty": True}, "on_error": "abort"}
        fid = self.flow(_approve(), _type_step("${%s}" % NAME, "m"), typing, _call())
        self.pause(fid)
        self.nowhere(fid)
        self.st.update(sub, {"variables": {NAME: {"type": "text"}}})
        self.resume(fid)
        shown = self.nowhere(fid)[-1]
        self.assertEqual(shown["input_vars"], {NAME: "***", "账号": "li"})
        self.assertIn("li", shown["steps"][-1]["detail"])
        self.assertEqual([a["text"] for _n, a in self.calls], [PASSWORD, PASSWORD, "li"])

    def test_sub_flow_that_cannot_be_found(self):
        fid = self.flow(_type_step("${%s}" % NAME), _type_step("${城市}", "u"), _approve(), _call("还没建"))
        self.pause(fid, **{NAME: PASSWORD, "城市": "呼和浩特市"})
        shown = self.nowhere(fid)[-1]
        self.assertIn("呼和浩特市", shown["steps"][1]["detail"], "没声明过的普通变量不受连累")
        self.assertEqual(shown["input_vars"], {NAME: "***", "城市": "呼和浩特市"})
        got = self.resume(fid, "failed")
        self.assertIn("还没建", got["data"]["error"], "缺的是哪个子流程，照旧说清楚")
        self.nowhere(fid)

    def test_found_out_only_after_entering_the_sub_flow(self):
        """要调哪个子流程跑起来才知道：前面几步写进回执的，认出来以后补抹；循环后面几轮也记得。"""
        self.st.create({"name": "登录", "variables": {NAME: {"type": "credential"}}, "steps": [_type_step("${%s}" % NAME)]})
        fid = self.flow(_type_step("${%s}" % NAME), _step("loop.forEach", "l", list=["登录", "登录"], var="谁"), _call("${谁}"), _type_step("${%s}" % NAME, "x"),
                        **{NAME: {"type": "text"}, "账号": {"type": "text"}})
        self.run_it(fid, **{NAME: PASSWORD, "账号": "li"})
        self.out = self.out.splitlines()[-1]  # 逐步进度是边跑边发的，发第一步时还认不出来；最后的结果和存下来的都要干净
        self.nowhere(fid)

    def test_single_step_trial(self):
        """单步试跑没有变量声明，靠名字认：密码不写原文，普通变量照旧看得到。"""
        got = self.rpa("run-step", step=_type_step("${城市}"), variables={"城市": "呼和浩特市"})
        self.assertIn("呼和浩特市", got["data"]["detail"])
        self.calls.clear()
        got = self.rpa("run-step", step=_type_step("${%s}" % NAME), variables={NAME: PASSWORD})
        self.assertEqual(got["data"]["status"], "succeeded", got)
        self.assertNotIn(PASSWORD, self.out + self.on_disk())
        self.assertEqual(self.calls[0][1]["text"], PASSWORD)
        got = self.rpa("run-step", step=_type_step("${空的}写死的字"), variables={"空的": ""})
        self.assertIn("写死的字", got["data"]["detail"], "没填的变量不拦、步骤里写死的字照旧显示")


# 每一种会用到变量的动作步骤，密码放进它每一个会写进回执的参数
ACTIONS = {
    "browser.navigate": dict(url="https://a.test/?t=${password}"),
    "browser.click": dict(text="${password}", locator={"value": "x"}),
    "browser.input": dict(text="${password}", into="口令", locator={"value": "x"}),
    "browser.select": dict(option="${password}", locator={"value": "x"}),
    "browser.scroll": dict(amount="${password}", locator={"stable_id": "#x"}),
    "desktop.click": dict(text="${password}", locator={"nearby_text": "${password}"}),
    "desktop.type": dict(value="x${password}", window="窗口${password}", locator={"nearby_text": "框"}),
    "desktop.hotkey": dict(keys="${password}"),
    "file.read": dict(path="${password}.txt"),
    "file.write": dict(path="a.txt", content="口令=${password}"),
    "file.copy": dict(source="a.txt", dest="${password}.txt"),
    "file.delete": dict(path="${password}.txt"),
    "shell.exec": dict(command="login --with ${password}"),
    "plugin.call": dict(tool="make_document", args={"title": "报告", "note": ["${password}"], "more": {"k": "${password}"}}),
}


class TestEveryStep(_Real):
    """逐一核对：每种步骤，成功、没做成、被拒、出错、要确认、有产物，写下来的都没有原文。"""

    ENDINGS = {
        "成功": ("已处理：", {}),
        "没做成": ("没点成：", {}),
        "被拒": ("未授权：", {"refused": True}),
        "报错": ("出错了：", {"error": True}),
        "抛异常": ("连不上：", ValueError()),
        "要确认": ("要确认：", {"confirm": {"kind": "x", "command": "说过的话"}}),
        "有产物": ("已生成：", {"file": {"name": "说过的话.docx", "b64": "aGk=", "ext": "docx"}, "files": [{"name": "说过的话.xlsx", "b64": "aGk="}]}),
    }

    def test_all_kinds_are_listed(self):
        self.assertEqual(set(ACTIONS), {*actions.TOOL_MAP, "plugin.call"}, "新加了动作步骤：把它的参数补进上面的清单")

    def nameless(self, value):
        """去掉产物的名字再核对：交付物叫什么由用户定，记录里照写，不抹。"""
        if isinstance(value, dict):
            return {k: self.nameless(v) for k, v in value.items() if not (k == "name" and "type" in value)}
        return [self.nameless(v) for v in value] if isinstance(value, list) else value

    def ran(self, secret, ending, *kinds):
        """把这几种步骤排成一条流程跑一遍，逐步核对。"""
        self.calls.clear()
        self.prefix, self.side = self.ENDINGS[ending]
        fid = self.flow(*(_step(k, k, "skip", **ACTIONS[k]) for k in kinds), _type_step("${username}", "u"),
                        username={"type": "text"}, password={"type": "text"})
        got = self.rpa("run", id=fid, input={"username": "li", "password": secret})["data"]
        inside = json.dumps(secret, ensure_ascii=False)[1:-1]
        events = [json.loads(line) for line in self.out.splitlines()]
        runs = self.rpa("runs", id=fid, n=20)["data"]
        for where, told in (("执行结果", events), ("磁盘", self.st.last_runs(fid, n=20)), ("历史", runs)):
            for part in (secret, secret[:7], inside):
                self.assertNotIn(part, json.dumps(self.nameless(told), ensure_ascii=False).replace("\\\\", "\\").replace('\\"', '"'), where)
        shown = runs[-1]
        for i, (kind, step) in enumerate(zip(kinds, shown["steps"], strict=False)):
            with self.subTest(kind=kind, ending=ending, secret=secret[:12]):
                self.assertEqual(step["kind"], kind)
                self.assertIn(inside, json.dumps(self.calls[i], ensure_ascii=False), "工具收到的是原文")
                self.assertIn("***", json.dumps(step, ensure_ascii=False))
        return got, shown

    def test_actions(self):
        for secret in (PASSWORD, LONG, 'a"b\\c-1'):
            for ending in self.ENDINGS:
                if ending == "要确认":
                    continue
                got, shown = self.ran(secret, ending, *ACTIONS)
                self.assertEqual(len(got["steps"]), len(ACTIONS) + 1)
                if ending == "成功":
                    self.assertEqual(got["status"], "succeeded", got)
                    self.assertIn("li", shown["steps"][-1]["detail"], "普通变量照旧写进回执")
                if ending == "有产物":
                    box = self.root / "rpa" / "logs" / "outputs"
                    for kind, step in zip(ACTIONS, got["steps"], strict=False):
                        self.assertEqual([(o["type"], (box / o["handoff"]).read_bytes()) for o in step["outputs"]], [("file", b"hi")] * 2, "产物本身不动")
                        self.assertNotIn("***", step["outputs"][0]["name"], "%s：产物的名字照旧" % kind)
                        self.assertIn(secret[2:3], step["outputs"][0]["name"])

    def test_waiting_for_a_yes(self):
        for kind in ACTIONS:
            got, shown = self.ran(LONG if kind == "shell.exec" else PASSWORD, "要确认", kind)
            self.assertEqual(got["status"], "waiting", kind)
            self.assertIn("***", shown["steps"][0]["confirmation"]["command"])

    def test_generated_text(self):
        fid = self.flow(_step("ai.generate", "g", prompt="写一句带 ${password} 的话"), _step("file.write", "w", path="a.txt", content="${last_output}"),
                        password={"type": "text"})
        with mock.patch.object(tools, "_CHAT_PROVIDERS", [{}]), mock.patch.object(digest, "_summarize", lambda p, s, u: u + "。"):
            self.run_it(fid, password=PASSWORD)
        self.assertEqual(self.calls[0][1]["content"], "写一句带 %s 的话。" % PASSWORD, "交给下一步的是原文，写出来的文件不能变成 ***")
        self.nowhere(fid)
        with mock.patch.object(tools, "_CHAT_PROVIDERS", [{}]), mock.patch.object(digest, "_summarize", side_effect=ValueError("模型说：" + LONG)):
            self.run_it(fid, "failed", password=LONG)
        self.nowhere(fid, LONG[:7])

    def test_builtin_steps(self):
        """校验、等待、条件、审批、循环、子流程这些内置步骤，也会把比对的内容写进回执。"""
        ref = "${password}"
        for name, steps in {
            "核对成功": [_step("assert.text", expected=ref, actual="前面%s后面" % ref)],
            "核对失败": [_step("assert.text", expected=ref, actual="别的")],
            "核对的是上一步": [_step("shell.exec", "c", command="echo %s" % ref), _step("assert.text", expected="没有这句")],
            "核对状态": [_step("assert.state", expected="别的", actual=ref)],
            "核对数量": [_step("assert.count", expected=ref, actual="1")],
            "等不到": [_step("wait.condition", condition="contains", value=ref, timeout=0.5)],
            "条件": [_step("condition.if", actual=ref, check="contains", value=ref), _type_step("${username}")],
            "审批理由": [_step("approval.request", reason="用 %s 登录" % ref)],
            "请人输入": [_step("input.request", prompt="口令是 %s 吗" % ref)],
            "没有这个子流程": [_call(ref)],
            "循环": [_step("loop.forEach", "l", list=[ref, "普通"], var="x"), _type_step("${x}")],
            "按条件循环": [_step("shell.exec", "c", command="echo %s" % ref), _step("loop.while", "w", check="contains", value=ref, max_iterations=1), _type_step(ref)],
        }.items():
            for secret in (PASSWORD, LONG):
                with self.subTest(name, secret=secret[:12]):
                    fid = self.flow(*steps, username={"type": "text"}, password={"type": "text"})
                    self.rpa("run", id=fid, input={"username": "li", "password": secret})
                    shown = self.nowhere(fid, secret, secret[:7])[-1]
                    self.assertTrue(shown["steps"], shown)

    def test_items_of_a_secret_list(self):
        """密码是一串、逐个拿去用：循环变量也算凭据，再短也抹。真列表、逗号分隔、写成 JSON 的都一样。"""
        for given in (["7q", "tok-很长-1"], "7q,tok-很长-1", '["7q", "tok-很长-1"]'):
            with self.subTest(given):
                self.calls.clear()
                fid = self.flow(_step("loop.forEach", "l", list="${几个口令}", var="这个"), _type_step("${这个}"), _step("assert.text", "a", expected="${这个}", actual="${last_output}"),
                                几个口令={"type": "credential"})
                self.run_it(fid, 几个口令=given, 账号="li")
                details = " ".join(s["detail"] for s in self.nowhere(fid, "7q", "tok-很长-1")[-1]["steps"])
                self.assertEqual(details.count("***"), 6, details)
                self.assertEqual([a["text"] for _n, a in self.calls], ["7q", "tok-很长-1"])

    def test_items_of_an_ordinary_list_stay(self):
        fid = self.flow(_step("loop.forEach", "l", list=["${password}", "普通的词"], var="这个"), _type_step("${这个}"), password={"type": "text"})
        steps = self.run_it(fid, password=PASSWORD)["steps"]
        self.assertIn("***", steps[1]["detail"])
        self.assertIn("普通的词", steps[2]["detail"])

    def test_password_inside_a_web_address(self):
        """浏览器给出的最终网址，有的符号编码过、有的没有，各处规矩还不一样。"""
        for secret, said in (("k9<Fz!2q", "k9%3CFz!2q"), ("my pass@2024", "my%20pass@2024"), ("my pass@2024", "my+pass%402024"), ("密码很长a/b", "%e5%af%86码%E5%BE%88%E9%95%BFa%2Fb")):
            with self.subTest(said):
                fid = self.flow(_step("browser.navigate", url="https://a.test/login?u=a&p=${password}", locator={"value": "x"}),
                                _step("file.write", "w", path="a.txt", content="${last_output}"), password={"type": "text"})
                with mock.patch.object(self, "tool", lambda name, args: self.calls.append(args) or ("已打开：登录（https://a.test/login?u=a&p=%s）" % said, {})):
                    steps = self.run_it(fid, password=secret)["steps"]
                self.assertEqual(steps[0]["detail"], "已打开：登录（https://a.test/login?u=a&p=***）")
                self.nowhere(fid, secret, said)
                self.assertIn(said, self.calls[-1]["content"], "写进文件的网址照旧")

    def test_same_password_in_another_variable(self):
        """另一个变量填了同一个密码，也不能写出来。"""
        fid = self.flow(_type_step("${再输一遍}"), _approve(), _type_step("${再输一遍}", "z"), **{NAME: {"type": "credential"}, "再输一遍": {"type": "text"}})
        self.pause(fid, **{NAME: PASSWORD, "再输一遍": PASSWORD, "账号": "li"})
        self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {NAME: "***", "再输一遍": "***", "账号": "li"})
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual([a["text"] for _n, a in self.calls], [PASSWORD, PASSWORD])

    def test_name_of_the_saved_command_output(self):
        """命令输出太长会另存一份，文件名取自命令开头：先抹掉密码再取。"""
        for secret in ("Hunter2024abc", "P@ss-2024!x"):
            with self.subTest(secret), tempfile.TemporaryFile() as said, tempfile.TemporaryFile() as err:
                command = "sshpass -p %s ssh a" % secret
                with hide.during(hide.words(secret)):
                    saved = Path(cmdtools._spill_full_output(command, said, 0, err, 0))
                self.assertRegex(saved.name, r"^\d{8}-\d{6}-sshpass--p-ssh-a(-\d)?\.log$")
                self.assertNotIn(secret, saved.read_text(encoding="utf-8"))
                self.assertTrue(saved.is_relative_to(fsafety.managed_root()))
        with tempfile.TemporaryFile() as said, tempfile.TemporaryFile() as err:
            self.assertRegex(Path(cmdtools._spill_full_output("echo keyword=abc", said, 0, err, 0)).name, r"-echo-keyword-abc\.log$", "没有凭据时，名字照旧")

    def test_audit_files(self):
        """操作电脑和跑命令各有一份审计文件，也在磁盘上。"""
        written = []

        def tool(name, args):
            caudit.record({"action": "click", "human": "点 %s" % args.get("command")})
            written.append(cmdtools._redact_secrets_in_cmd(args.get("command")))
            return "已执行", {}
        fid = self.flow(_step("shell.exec", command="login ${username} ${password}"), username={"type": "text"}, password={"type": "text"})
        with mock.patch.object(self, "tool", tool):
            self.run_it(fid, username="li", password=PASSWORD)
        self.nowhere(fid)
        self.assertEqual(written, ["login li ***"])
        self.assertIn("login li ***", caudit.read_recent()[-1]["human"])
        self.assertEqual(cmdtools._redact_secrets_in_cmd("login li " + PASSWORD), "login li " + PASSWORD, "只管流程正在执行的那一步")


class TestLoopVariable(_Real):
    """逐项循环：这一项放在哪个变量里，那个变量算不算凭据，和直接填的变量同一把尺。"""

    TWO = ["Abc12345", "Xyz98765"]

    def told(self, flow_id, progress=True, **values):
        """跑一遍，核对写下来的都没有原文。列表就写在流程文件里，所以不查整个磁盘。progress＝实时进度也要干净。"""
        self.calls.clear()
        got = self.run_it(flow_id, **values)
        said = self.out if progress else self.out.splitlines()[-1]
        for text in (said, json.dumps(self.st.last_runs(flow_id, n=20), ensure_ascii=False), json.dumps(self.rpa("runs", id=flow_id, n=20), ensure_ascii=False)):
            for secret in self.TWO:
                self.assertNotIn(secret, text)
        return got["steps"]

    def typed_in(self):
        return [a["text"] for _n, a in self.calls if "text" in a]

    def test_named_password(self):
        for given in (self.TWO, ",".join(self.TWO), json.dumps(self.TWO)):
            with self.subTest(given):
                fid = self.flow(_step("loop.forEach", "l", list=given, var="密码"), _type_step("${密码}"), _step("shell.exec", "c", command="login ${密码}"),
                                _step("file.write", "w", path="a.txt", content="${last_output}"))
                steps = self.told(fid)
                self.assertEqual([s["kind"] for s in steps if "***" in s["detail"]], ["browser.input", "shell.exec", "file.write"] * 2)
                self.assertEqual(self.typed_in(), self.TWO, "打进去的还是原文")
                self.assertEqual([a["content"] for _n, a in self.calls if "content" in a], ["已处理：login %s。接着可 read 看结果。" % w for w in self.TWO], "写进文件的也是")

    def test_short_items_only_hidden_where_used(self):
        fid = self.flow(_step("loop.forEach", "l", list=["12"], var="口令"), _type_step("${口令}"), _step("wait.timeout", "w", seconds=12))
        steps = self.run_it(fid)["steps"]
        self.assertIn("处理：*** ", steps[1]["detail"])
        self.assertEqual(steps[2]["detail"], "已等待 12 秒")

    def test_ordinary_names_stay(self):
        fid = self.flow(_step("loop.forEach", "l", list=self.TWO, var="型号"), _type_step("${型号}"))
        self.assertEqual([w in s["detail"] for w, s in zip(self.TWO, self.run_it(fid)["steps"][1:], strict=True)], [True, True])

    def test_declared_by_the_sub_flow(self):
        self.st.create({"name": "登录", "variables": {"暗号": {"type": "credential"}}, "steps": [_type_step("${暗号}")]})
        inner = [_step("loop.forEach", "l", list=self.TWO, var="暗号"), _type_step("${暗号}", "before")]
        with self.subTest("子流程的名字写死"):
            self.assertIn("***", self.told(self.flow(*inner, _call("登录"), _type_step("${暗号}", "after")))[1]["detail"])
            self.assertEqual(self.typed_in(), [w for w in self.TWO for _ in range(3)])
        with self.subTest("跑起来才知道是哪个子流程"):
            fid = self.flow(_step("loop.forEach", "who", list=["登录"], var="谁"), *inner, _call("${谁}"), _type_step("${暗号}", "after"))
            self.told(fid, progress=False)
            self.assertEqual(self.typed_in(), [w for w in self.TWO for _ in range(3)])
        with self.subTest("第二轮才进子流程，第一轮写下的也要补抹"):
            fid = self.flow(_step("loop.forEach", "who", list=["登录"], var="谁"), *inner,
                            _step("condition.if", "i", actual="${暗号}", check="equals", value=self.TWO[1]), _call("${谁}"))
            self.told(fid, progress=False)
            self.assertEqual(self.typed_in(), [self.TWO[0], self.TWO[1], self.TWO[1]])

    def test_same_name_as_a_filled_in_password(self):
        """循环变量和外面填好的密码同名：外面那个的原文也还要抹，页面上可能读得到。"""
        for sub in (None, "登录"):
            with self.subTest(sub=sub):
                name = "密码" if sub is None else "暗号"
                if sub:
                    self.st.create({"name": sub, "variables": {name: {"type": "credential"}}, "steps": [_type_step("${%s}" % name)]})
                steps = [_step("loop.forEach", "l", list=self.TWO, var=name), _type_step("${%s}" % name), *([_call("${谁}")] if sub else [])]
                if sub:
                    steps.insert(0, _step("loop.forEach", "who", list=[sub], var="谁"))
                fid = self.flow(*steps, **{name: {"type": "text"}})
                self.prefix = "页面上写着 %s：" % PASSWORD
                self.told(fid, progress=not sub, **{name: PASSWORD})
                self.assertNotIn(PASSWORD, self.on_disk())
                self.assertEqual(self.typed_in()[0], self.TWO[0])

    def test_list_passed_in(self):
        """整串密码是执行时填的一个变量：变量名看不出来是密码，但循环说了每一项是，变量的值也不能写出来。"""
        loop, use = _step("loop.forEach", "l", list="${账号口令表}", var="密码"), _type_step("${密码}")
        self.st.create({"name": "登录", "variables": {"暗号": {"type": "credential"}}, "steps": [_type_step("${暗号}")]})
        self.st.create({"name": "挨个登录", "steps": [loop, use]})
        whose = {**loop, "params": {"list": "${账号口令表}", "var": "暗号"}}
        nested = [_step("loop.forEach", "o", list="${账号口令表}", var="一批"), _step("loop.forEach", "l", list="${一批}", var="密码"), use]
        sub = [_step("loop.forEach", "who", list=["挨个登录"], var="谁"), _call("${谁}")]
        declared = [_step("loop.forEach", "who", list=["登录"], var="谁"), whose, _call("${谁}")]
        text = ",".join(self.TWO)
        for name, given, steps, progress in (("列表", self.TWO, [loop, use], True), ("文本", text, [loop, use], True), ("两层循环", [[w] for w in self.TWO], nested, True),
                                             ("子流程里循环", text, [_call("挨个登录")], True), ("子流程声明的", text, [whose, _call("登录")], True),
                                             ("跑起来才知道的子流程里循环", text, sub, False), ("跑起来才知道的子流程声明的", text, declared, False)):
            with self.subTest(name):
                fid = self.flow(_type_step("${账号口令表}", "early"), *steps, 账号口令表={"type": "text"}, 城市={"type": "text"})
                self.told(fid, progress, 账号口令表=given, 城市="呼和浩特市")
                self.assertEqual(self.typed_in(), [given, *self.TWO], "打进去的还是原文")
                self.assertEqual(self.st.latest_run(fid)["input_vars"], {"账号口令表": "***", "城市": "呼和浩特市"})
                for secret in self.TWO:
                    self.assertNotIn(secret, self.on_disk())

    def test_list_passed_in_then_paused(self):
        """在循环之前、循环里面停下来等人，暂停记录里也没有。每一项由几个变量写成的，那几个都算。"""
        loop, use = _step("loop.forEach", "l", list=["${甲的}", "${乙的}"], var="密码"), _type_step("${密码}")
        for name, steps in (("之前", [_approve(), loop, use]), ("里面", [loop, use, _approve()])):
            with self.subTest(name):
                fid = self.flow(*steps, 甲的={"type": "text"}, 乙的={"type": "text"})
                self.pause(fid, 甲的=self.TWO[0], 乙的=self.TWO[1], 账号="li")
                self.assertEqual(self.nowhere(fid, *self.TWO)[-1]["resume_vars"], {"账号": "li"})

    def test_ordinary_list_passed_in_stays(self):
        fid = self.flow(_step("loop.forEach", "l", list="${清单}", var="型号"), _type_step("${型号}"))
        self.run_it(fid, 清单=self.TWO)
        self.assertEqual(self.st.latest_run(fid)["input_vars"], {"清单": str(self.TWO)})

    def test_list_read_by_an_earlier_step(self):
        """这串密码是前面一步读出来的：那一步的说明里也不留。"""
        fid = self.flow(_step("plugin.call", "p", tool="read_list", args={}), _step("loop.forEach", "l", list="${last_output}", var="密码"), _type_step("${密码}"))
        real = self.tool
        with mock.patch.object(self, "tool", lambda name, args: (",".join(self.TWO), {}) if name == "read_list" else real(name, args)):
            self.told(fid, progress=False)
        self.assertEqual(self.typed_in(), self.TWO)


class TestFoundAfterThePause(_Real):
    """要调哪个子流程跑起来才知道。在它前面就暂停的，记录里只能先按普通变量存；跑进去认出来以后，旧记录里的也换掉。"""

    def tool(self, name, args):
        return ("登录", {}) if name == "pick" else super().tool(name, args)

    def setUp(self):
        super().setUp()
        self.st.create({"name": "登录", "variables": {"暗号": {"type": "credential"}}, "steps": [_type_step("${暗号}")]})
        self.fid = self.flow(_type_step("${暗号} ${账号}", "early"), _approve(), _step("plugin.call", "p", tool="pick", args={}), _call("${last_output}"),
                             暗号={"type": "text"}, 账号={"type": "text"})
        self.values = {"暗号": PASSWORD, "再输一遍": PASSWORD, "账号": "li"}

    def check(self, count):
        runs = self.nowhere(self.fid)
        self.assertEqual(len(runs), count)
        hidden = {"暗号": "***", "再输一遍": "***", "账号": "li"}
        for run in runs:
            self.assertEqual((run["input_vars"], run.get("resume_vars", hidden)), (hidden, hidden), "普通变量照旧看得到；另一个变量填了同一个密码，也不写")
        self.assertIn("处理：*** li", runs[0]["steps"][0]["detail"])
        self.assertEqual([a["text"] for _n, a in self.calls], [PASSWORD + " li"] * (count - 1) + [PASSWORD], "打进去的还是原文")

    def test_cleaned_after_going_on(self):
        self.pause(self.fid, **self.values)
        self.assertIn(PASSWORD, self.on_disk(), "前置：暂停那一刻还认不出来")
        self.resume(self.fid)
        self.check(2)

    def test_cleaned_after_starting_over(self):
        """没有接着跑，而是从头重跑到子流程：早先那次暂停的记录也换掉。"""
        self.pause(self.fid, **self.values)
        self.pause(self.fid, **self.values)
        self.resume(self.fid)
        self.check(3)


class TestNextStepStillGetsTheText(_Real):
    """记录里抹掉，不能连累流程本身。"""

    def test_typed_then_checked(self):
        """打完字再核对打了什么，照旧通过；写进文件的也是原文。"""
        for typing in (_type_step("${password}"), dict(_type_step("${password}"), kind="desktop.type", params={"value": "${password}"})):
            for declared in ("text", "credential"):
                with self.subTest(typing["kind"], declared=declared):
                    fid = self.flow(typing, _step("assert.text", "a", expected="${password}"), _step("condition.if", "c", check="contains", value="${password}"),
                                    _step("file.write", "w", path="${password}.txt", content="${page_text}"), password={"type": declared})
                    self.run_it(fid, password=PASSWORD)
                    self.assertIn(PASSWORD, self.calls[-1][1]["content"])
                    self.assertEqual(self.calls[-1][1]["path"], PASSWORD + ".txt")
                    self.nowhere(fid)

    def test_failed_step_hands_on_what_it_said(self):
        """没做成的步骤，下一步拿到的是它那句话的前一百多字。记录里抹掉，拿到的不改，断在密码中间也一样。"""
        for secret in (PASSWORD, LONG):
            with self.subTest(secret[:12]):
                fid = self.flow(_step("shell.exec", "c", "skip", command="login ${password}"), _step("condition.if", "i", check="contains", value="没点成"),
                                _step("file.write", "w", "skip", path="a.txt", content="${last_output}"), password={"type": "text"})
                self.prefix = "没点成："
                self.rpa("run", id=fid, input={"password": secret})
                self.nowhere(fid, secret, secret[:7])
                self.assertEqual(self.calls[-1][1]["content"], ("没点成：login %s。接着可 read 看结果。" % secret)[:240])

    def test_success_check_compares_the_original(self):
        fid = self.flow(dict(_step("shell.exec", command="echo ${api_token}"), success_check={"contains": "${api_token}"}))
        self.assertNotIn("unverified", self.run_it(fid, api_token="tok-1234"))
        self.nowhere(fid, "tok-1234")

    def test_words_that_merely_look_alike_stay(self):
        """密码很短：只在用到它的步骤里抹，别的步骤里碰巧一样的字不动。"""
        fid = self.flow(_type_step("${password}"), _step("wait.timeout", "w", seconds=12), _type_step("${username}12", "u"))
        steps = self.run_it(fid, password="12", username="li")["steps"]
        self.assertIn("处理：*** ", steps[0]["detail"])
        self.assertEqual(steps[1]["detail"], "已等待 12 秒")
        self.assertIn("li12", steps[2]["detail"])

    def test_receipt_kept_for_reuse(self):
        """高风险步骤成功后留一份回执，下次同一笔不重复执行。交给下一步的那段原样存、原样用；说明里不写密码。"""
        step = dict(_step("shell.exec", "pay", command="pay ${password} ${username}"), risk="high", idempotency_key="k-1")
        fid = self.flow(_approve(), step, _step("assert.text", "a", expected="${password}"), _step("file.write", "w", path="a.txt", content="${last_output}|${page_text}"),
                        username={"type": "text"}, password={"type": "text"})
        for again in (False, True):
            self.pause(fid, username="li", password=PASSWORD)
            steps = self.resume(fid)["data"]["steps"]
            self.assertEqual(steps[0].get("reused", False), again)
            self.assertIn("pay *** li", steps[0]["detail"])
            receipt = self.st.successful_receipt(fid, "pay", "k-1")
            self.assertEqual(receipt["output"], "已处理：pay %s li。接着可 read 看结果。" % PASSWORD)
            self.assertNotIn(PASSWORD, receipt["detail"] + self.out + json.dumps(self.st.last_runs(fid, n=20), ensure_ascii=False))
        self.assertEqual([n for n, _a in self.calls], ["run_command", "write_file", "write_file"], "付款那步没有重做")
        self.assertEqual(self.calls[1], self.calls[2], "第二次写进文件的和第一次一字不差")

    def test_old_receipts_are_never_rewritten(self):
        step = dict(_step("shell.exec", "pay", command="pay ${%s}" % NAME), risk="high", idempotency_key="k-1")
        fid = self.make(steps=[_approve(), step, _step("file.write", "w", path="a.txt", content="${last_output}")])
        self.st.record_success_receipt(fid, "pay", "k-1", {"status": "succeeded", "detail": "付款 " + PASSWORD, "output": "付款 %s 完成" % PASSWORD})
        before = self.st._receipts_file(fid).read_bytes()
        self.pause(fid)
        self.assertTrue(self.resume(fid)["data"]["steps"][0]["reused"])
        self.assertEqual(self.calls, [("write_file", {"path": "a.txt", "content": "付款 %s 完成" % PASSWORD})])
        self.assertEqual(self.st._receipts_file(fid).read_bytes(), before)
        self.assertNotIn(PASSWORD, self.out + json.dumps(self.st.last_runs(fid), ensure_ascii=False))


class TestNotASecret(_Real):
    """名字里碰巧带 key、token 的普通变量不是密码：说明、产物、记录、历史都不动。"""

    def test_which_names_count(self):
        for name in ("password", "PASSWD", "pwd", "user_password", "userPassword", "DBPassword", "secret", "client_secret", "credential", "api_key", "apiKey", "apikey",
                     "access_token", "authToken", "token", "api_token", "密码", "登录密码", "确认密码", "口令", "短信验证码",
                     "user_pass", "userPass", "login_pass", "db_user_pass", "secret_key", "secretKey", "AWS_SECRET_ACCESS_KEY", "accessKey", "api_secret"):
            self.assertTrue(runner._named_secret(name, {"type": "text"}), name)
            for kind in ("list", "number"):
                self.assertFalse(runner._named_secret(name, {"type": kind}), "明确声明成列表、数字的不靠名字猜")
        for name in ("keyword", "keywords", "key", "hotkey", "monkey", "max_tokens", "tokens", "token_count", "secretary", "password_length",
                     "pass", "boarding_pass", "user_pass_count", "secret_key_length", "access_key_id", "密码长度", "账号", "城市"):
            self.assertFalse(runner._named_secret(name, None), name)

    def test_nothing_changes_for_them(self):
        values = {"keyword": "人工智能大会", "keywords": ["手机", "电脑"], "max_tokens": 2000, "token_count": "3500"}
        self.side = {"file": {"name": "说过的话.docx", "b64": "aGk=", "ext": "docx"}}
        fid = self.flow(_type_step("${keyword}"), _step("shell.exec", "c", command="一共 2000 条，${max_tokens} ${token_count}"), _approve(),
                        _type_step("${keywords}", "z"), keyword={"type": "text"}, keywords={"type": "list"}, max_tokens={"type": "number"})
        self.pause(fid, **values)
        paused = self.st.latest_run(fid)
        self.assertEqual(paused["resume_vars"], values)
        self.assertFalse({"resume_sealed", "resume_refill"} & set(paused))
        self.assertIn("人工智能大会", paused["steps"][0]["detail"])
        self.assertIn("人工智能大会", paused["steps"][0]["outputs"][0]["name"])
        self.assertIn("一共 2000 条，2000 3500", paused["steps"][1]["detail"])
        self.resume(fid)
        self.run_it(fid, "waiting", **values)
        first = self.st.last_runs(fid, n=20)[0]
        self.assertEqual(first, paused, "又跑了两趟，以前的记录一个字都不能动")
        self.assertEqual(self.rpa("runs", id=fid, n=20)["data"], self.st.last_runs(fid, n=20), "历史照原样给")


class TestWords(unittest.TestCase):
    """拿到原文以后怎么从文字里抹。"""

    def test_every_way_it_may_be_written(self):
        for text in ('a"b\\c d', "口令 1", ["甲甲甲甲", 'a"b\\c'], {"k": 12345}):
            for said in (str(text), json.dumps(text, ensure_ascii=False), quote(str(text)), quote_plus(str(text))):
                shown = hide.scrub("前 %s 后" % said, hide.words(text))
                self.assertTrue(shown.startswith("前 ") and shown.endswith(" 后") and "***" in shown, shown)
                self.assertFalse(any(w in shown for w in hide.words(text)), shown)

    def test_half_left_by_an_earlier_cut(self):
        words = hide.words(LONG)
        for said in ("已完成：输入“%s…”" % LONG[:20], ("输" * 90 + LONG)[:200], "输" * 120 + LONG[:60] + "（该动作未执行）", "输" * 120 + LONG[:9] + "　〔产出：x〕"):
            shown = hide.scrub(said, words)
            self.assertNotIn(LONG[:4], shown)
            self.assertIn("***", shown)

    def test_ordinary_words_that_start_the_same_stay(self):
        words = hide.words("登录密码2024")
        for said in ("已在「登录密码」框里输入：li", "登录密码（必填）", "请核对登录密码", ""):
            self.assertEqual(hide.scrub(said, words), said)

    def test_nothing_to_hide(self):
        for blank in (None, "", "  ", [], {}, True, "***"):
            self.assertEqual(hide.words(blank), frozenset(), blank)
        self.assertEqual(hide.now("口令"), "口令")
        self.assertIsNone(hide.now(None))


class TestOldRecords(_Real):
    """旧版本留下的记录：只把凭据变量的明文值换成 ***，步骤说明、报错、产物名字一个字不改。"""

    def old(self, fid, **more):
        said = "已往当前光标所在的框输入：%s。接着可 read / collect 看结果。"
        self.st.record_run(fid, {"status": "succeeded", "run_id": "old", "error": "首个失败：" + said % "人工智能大会", "steps": [
            {"id": "u", "kind": "browser.input", "status": "succeeded", "detail": said % "人工智能大会", "outputs": [{"type": "file", "name": "人工智能大会 报价.xlsx"}]}],
            "files": [{"stepId": "u", "name": "人工智能大会 报价.xlsx", "url": "/media/1.xlsx"}], **more})
        return self.st.last_runs(fid, n=20)[-1]

    def test_only_the_values_are_masked(self):
        self.st.create({"name": "登录", "variables": {"暗号": {"type": "credential"}}, "steps": [_type_step("${账号}")]})
        given = {NAME: "人工智能大会", "暗号": "人工智能大会", "keyword": "人工智能大会", "账号": "li", "登录密码": ""}
        fid = self.make(steps=[_type_step("${账号}", "u"), _call()])
        before = self.old(fid, input_vars=given, resume_vars=given)
        self.rpa("runs", id=fid, n=20)
        masked = {**given, NAME: "***", "暗号": "***"}
        want = {**before, "input_vars": masked, "resume_vars": masked}
        self.assertEqual(json.loads(self.out)["data"], [want], "看历史时就遮住")
        self.assertEqual(self.st.last_runs(fid), [before], "只是看看，不改磁盘")
        self.run_it(fid, **{NAME: "人工智能大会", "账号": "li"})
        self.assertEqual(self.st.last_runs(fid)[0], want, "再跑一次才改，别的内容不动")

    def test_stopped_run_masks_too(self):
        fid = self.make()
        self.old(fid, status="waiting", paused_node_index=1, resume_vars={NAME: PASSWORD, "账号": "li"})
        self.rpa("record-stopped", id=fid, run={"status": "failed", "not_started": True})
        self.assertIn(PASSWORD, self.on_disk(), "没跑起来不算，断点还要用")
        self.rpa("record-stopped", id=fid, run={"status": "stopped"})
        self.assertEqual(self.st.last_runs(fid)[0]["resume_vars"], {NAME: "***", "账号": "li"})
        self.assertNotIn(PASSWORD, self.on_disk())

    def test_unreadable_flow_does_not_block_the_record(self):
        fid = self.make()
        self.old(fid, input_vars={"password": PASSWORD, "账号": "li"})
        self.st._file(fid).write_text("坏的", encoding="utf-8")
        self.rpa("record-stopped", id=fid, run={"status": "stopped"})
        self.assertEqual([r.get("input_vars") for r in self.st.last_runs(fid)], [{"password": "***", "账号": "li"}, None])


if __name__ == "__main__":
    unittest.main()
