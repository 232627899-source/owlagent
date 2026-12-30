# -*- coding: utf-8 -*-
"""流程暂停等审批时，用户填的密码怎么存、怎么接着用：
记录里只有密文；密钥读不到就不留底，续跑前请用户重新填；旧记录里的明文照常能续跑，用完抹掉；
看历史、导出、结果回执都拿不到密码和密文。普通变量照旧原样存、原样给。

执行步骤用替身，只记下「会打出什么字」，不真碰浏览器和键盘。
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import cli, csafety, rpatools, tools
from owlagent_engine.rpa import actions, resume_seal, runner, store
from tests.fixtures.rpa_cli_state import isolated_rpa_cli

PASSWORD = "Hunter-2-很长"
KEY = "ab" * 32
OTHER_KEY = "cd" * 32
NAME = "密码"


def _type_step(ref, step_id="fill"):
    return {"id": step_id, "kind": "browser.input", "risk": "low", "locator": {"stable_id": "#box"},
            "params": {"text": ref}, "success_check": {"not_empty": True}, "on_error": "abort"}


def _call(flow="登录", step_id="sub", **more):
    return {"id": step_id, "kind": "subprocess.call", "risk": "low", "params": {"flow": flow},
            "success_check": {"not_empty": True}, "on_error": "abort", **more}


def _approve(step_id="ok"):
    return {"id": step_id, "kind": "approval.request", "risk": "low", "params": {"reason": "确认登录"},
            "success_check": {"not_empty": True}, "on_error": "abort"}


class _Case(unittest.TestCase):
    key = KEY

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="owl-rpa-seal-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        io_tmp = tempfile.TemporaryDirectory(prefix="owl-rpa-seal-io-")
        self.addCleanup(io_tmp.cleanup)
        env = mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": str(self.root), "OWLAGENT_DATA_ROOTS": io_tmp.name,
                                           "OWLAGENT_FS_ROOT": io_tmp.name, "OWLAGENT_PUBLIC_MODE": ""})
        env.start()
        self.addCleanup(env.stop)
        self.other_root = Path(io_tmp.name)
        if self.key:
            self.write_key(self.key)
        self.st = store.FlowStore(str(self.root))
        self.typed = []

    def write_key(self, text, name=".vault-key", root=None):
        ((root or self.root) / name).write_text(text, encoding="utf-8")

    def make(self, variables=None, steps=None):
        return self.st.create({"name": "登录后审批", "variables": variables or {
            NAME: {"type": "credential", "desc": "登录口令"}, "账号": {"type": "text"}},
            "steps": steps or [_approve(), _type_step("${账号}", "user"), _type_step("${%s}" % NAME)]})["id"]

    def _execute(self, node, run_tool_fn=None):
        self.typed.append(node["params"].get("text"))
        return {"status": "succeeded", "detail": "已填写", "output": "已填写"}

    def rpa(self, sub, **req):
        """走后端真正用的入口（rpa 子命令），返回最后一条事件；全部输出留在 self.out。"""
        names = ("set_browser", "set_fs_read", "set_fs_write", "set_shell", "set_operate",
                 "set_operate_act", "set_disabled_tools", "set_attended", "set_task_event")
        buf = io.StringIO()
        with mock.patch.object(cli, "_wire_capability_contexts", lambda *a, **k: None), \
                isolated_rpa_cli(), \
                mock.patch.multiple(tools, **{n: mock.DEFAULT for n in names}), \
                mock.patch.object(runner, "execute_step", side_effect=self._execute), \
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(req, ensure_ascii=False))), \
                contextlib.redirect_stdout(buf):
            ns = cli.build_parser().parse_args(["rpa", sub])
            ns.func(ns)
        self.out = buf.getvalue()
        return json.loads(self.out.splitlines()[-1])

    def pause(self, flow_id, **values):
        got = self.rpa("run", id=flow_id, input=values or {NAME: PASSWORD, "账号": "li"})
        self.assertEqual(got["data"]["status"], "waiting", got)
        return got

    def refused(self, flow_id, **req):
        """续跑被引擎拦下，后端随后会补一条「没跑起来」的记录。"""
        got = self.rpa("run", id=flow_id, resume=True, **req)
        self.assertEqual(got["type"], "error", got)
        self.rpa("record-stopped", id=flow_id, run={"status": "failed", "not_started": True, "error": got["error"]})
        return got["error"]

    def on_disk(self):
        """数据根里除密钥外的全部文件内容。"""
        return "\n".join(p.read_text(encoding="utf-8") for p in self.root.rglob("*")
                         if p.is_file() and not p.name.startswith(".vault-key"))

    def resume(self, flow_id, status="succeeded", **values):
        got = self.rpa("run", id=flow_id, resume=True, **({"input": values} if values else {}))
        self.assertEqual((got.get("data") or {}).get("status"), status, got)
        return got

    def nowhere(self, flow_id, *secrets):
        """执行结果（刚跑完的那一次）、磁盘、历史里都没有这些密码。返回历史。"""
        result, shown = self.out, self.rpa("runs", id=flow_id, n=20)["data"]
        for secret in secrets or (PASSWORD,):
            for where, text in (("执行结果", result), ("磁盘", self.on_disk()), ("历史", self.out)):
                self.assertNotIn(secret, text, where)
        return shown


class TestSealed(_Case):
    def test_compound_names_protected_on_disk_and_on_resume(self):
        for name in ("user_pass", "secret_key", "accessKey", "db_userPass"):
            with self.subTest(name=name):
                self.typed.clear()
                fid = self.make(variables={name: {"type": "text"}}, steps=[_approve(), _type_step("${%s}" % name)])
                self.pause(fid, **{name: PASSWORD})
                self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {name: "***"})
                self.assertIn(name, self.st.latest_run(fid)["resume_sealed"])
                self.resume(fid)
                self.assertEqual(self.typed, [PASSWORD])
                self.nowhere(fid)

    def test_password_is_encrypted_on_disk_and_still_used_on_resume(self):
        fid = self.make()
        self.pause(fid)
        self.assertNotIn(PASSWORD, self.on_disk())
        saved = self.st.latest_run(fid)
        self.assertEqual(saved["resume_vars"], {"账号": "li"}, "普通变量照旧原样存")
        self.assertRegex(saved["resume_sealed"][NAME], r"^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$")
        done = self.rpa("run", id=fid, resume=True)
        self.assertEqual(done["data"]["status"], "succeeded", done)
        self.assertEqual(self.typed, ["li", PASSWORD])
        self.assertNotIn("resume_sealed", self.on_disk(), "跑完了，密文也不留")

    def test_nothing_about_the_password_leaves_the_record(self):
        fid = self.make()
        self.pause(fid)
        sealed = self.st.latest_run(fid)["resume_sealed"][NAME]
        result = self.out
        shown = self.rpa("runs", id=fid, n=20)["data"][-1]  # 面板看历史、导出历史都走这里
        self.assertEqual(shown["input_vars"], {NAME: "***", "账号": "li"})
        self.assertNotIn("resume_refill", shown, "解得开就不用请用户重新填")
        self.assertEqual(shown["resume_vars"], {"账号": "li"}, "普通变量照旧看得到")
        for secret in (PASSWORD, sealed, "resume_sealed"):
            self.assertNotIn(secret, result, "执行结果")
            self.assertNotIn(secret, self.out, "历史")

    def test_new_value_on_resume_wins(self):
        fid = self.make()
        self.pause(fid)
        self.rpa("run", id=fid, resume=True, input={NAME: "刚改的密码"})
        self.assertEqual(self.typed, ["li", "刚改的密码"])

    def test_pausing_twice_keeps_it_sealed(self):
        fid = self.make(steps=[_approve("a"), _approve("b"), _type_step("${%s}" % NAME)])
        self.pause(fid)
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "waiting")
        self.assertNotIn(PASSWORD, self.on_disk())
        self.assertEqual(sum("resume_sealed" in r for r in self.st.last_runs(fid, n=9)), 1, "只有最新的断点还留着")
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, [PASSWORD])

    def test_stopped_before_the_first_step_keeps_the_breakpoint(self):
        """刚点继续就点停止：引擎一看到停止旗就收尾，一步没跑。停在审批的那次还得能接着跑，填过的密码也还在。"""
        fid = self.make()
        self.pause(fid)
        flag = Path(csafety._round_flag_path(fid))
        flag.write_text("用户停止了这条流程", encoding="utf-8")  # 后端收到「停止」落的就是这个文件
        self.assertTrue(self.resume(fid, "stopped")["data"].get("not_started"))
        self.assertEqual(self.st.latest_run(fid)["status"], "waiting")
        flag.unlink()
        self.resume(fid)
        self.assertEqual(self.typed, ["li", PASSWORD])

    def test_undeclared_english_name_and_non_text_value(self):
        fid = self.make(variables={"条目": {"type": "list"}}, steps=[_approve(), _type_step("${api_token}"), _type_step("${条目}", "b")])
        self.pause(fid, api_token=["t-1", "t-2"], 条目=["甲", "乙"])
        self.assertNotIn("t-1", self.on_disk())
        self.rpa("run", id=fid, resume=True)
        self.assertEqual(self.typed, [["t-1", "t-2"], ["甲", "乙"]], "取回来还是原来的类型")

    def test_paused_from_chat(self):
        fid = self.make()
        with mock.patch.object(rpatools, "_RPA_SCOPE", {"ws": ""}):
            said = rpatools.tool_rpa_run_flow({"flow": fid, "variables": {NAME: PASSWORD, "账号": "li"}})
            said += rpatools.tool_rpa_analyze_failure({"flow": fid}) + rpatools.tool_rpa_run_status({})
        self.assertNotIn(PASSWORD, said + self.on_disk())
        self.assertNotIn(self.st.latest_run(fid)["resume_sealed"][NAME], said)
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, ["li", PASSWORD])

    def test_damaged_key_falls_back_to_its_backup(self):
        self.write_key("不是密钥")
        self.write_key(KEY + "\n", ".vault-key.bak")
        fid = self.make()
        self.pause(fid)
        self.assertIn(NAME, self.st.latest_run(fid)["resume_sealed"])

    def test_single_step_trial_does_not_record_its_variables(self):
        step = {"id": "w", "kind": "file.write", "risk": "high", "idempotency_key": "k1", "params": {"path": "a.txt", "content": "${%s}" % NAME},
                "success_check": {"not_empty": True}, "on_error": "abort"}
        req = {"step": step, "variables": {NAME: PASSWORD}}
        self.assertEqual(self.rpa("run-step", **req)["data"]["status"], "waiting")
        self.assertNotIn(PASSWORD, self.on_disk())
        with mock.patch.object(self, "_execute", lambda node, run_tool_fn=None: self.typed.append(node["params"]["content"])
                               or {"status": "succeeded", "detail": "ok"}):
            self.assertEqual(self.rpa("run-step", **req, resume=True)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, [PASSWORD])


class TestSubFlow(_Case):
    """密码只在子流程里声明成凭据，父流程没声明，或者声明成了普通文本。"""

    def login(self, name="登录", steps=None, declared=True):
        return self.st.create({"name": name, "variables": {NAME: {"type": "credential"}} if declared else {},
                               "steps": steps or [_type_step("${%s}" % NAME)]})["id"]

    def main(self, *steps, **variables):
        return self.make(variables=variables or {"账号": {"type": "text"}}, steps=list(steps))

    def test_resumed_then_paused_again(self):
        self.login()
        fid = self.main(_call(), _approve("a"), _approve("b"), _type_step("${账号}", "user"))
        self.pause(fid)
        self.nowhere(fid)
        self.resume(fid, "waiting")
        self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {NAME: "***", "账号": "li"})
        self.assertIn(NAME, self.st.latest_run(fid)["resume_sealed"])
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD, "li"])

    def test_resumed_to_the_end(self):
        self.login()
        fid = self.main(_call(), _approve(), _type_step("${账号}", "user"))
        self.pause(fid)
        self.resume(fid, 账号="wang", **{NAME: "刚改的密码"})
        self.assertEqual(self.nowhere(fid, PASSWORD, "刚改的密码")[-1]["input_vars"], {NAME: "***", "账号": "wang"})

    def test_paused_before_the_sub_flow_is_entered(self):
        self.login()
        for declared in ({"账号": {"type": "text"}}, {NAME: {"type": "text"}, "账号": {"type": "text"}}):
            with self.subTest(declared):
                self.typed.clear()
                fid = self.main(_approve(), _call(), **declared)
                self.pause(fid)
                self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {NAME: "***", "账号": "li"})
                self.resume(fid)
                self.nowhere(fid)
                self.assertEqual(self.typed, [PASSWORD])

    def test_nested_and_named_by_a_variable(self):
        self.login()
        self.login("中层", [_call("登录")], declared=False)
        self.login("外层", [_call("中层")], declared=False)
        fid = self.main(_approve(), _call("${哪个}"), 哪个={"type": "text", "default": "外层"})
        self.pause(fid)
        self.nowhere(fid)
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD])

    def test_sub_flow_edited_while_paused(self):
        """暂停期间子流程改了，不再声明凭据：上一条记录里当凭据存的，接着当凭据。"""
        sub = self.login()
        fid = self.main(_call(), _approve("a"), _approve("b"), _type_step("${账号}", "user"))
        self.pause(fid)
        self.st.update(sub, {"variables": {NAME: {"type": "text"}}})
        self.resume(fid, "waiting")
        self.nowhere(fid)
        self.resume(fid)
        self.nowhere(fid)

    def test_sub_flow_that_cannot_be_found(self):
        """认不出要调哪个子流程：名字就是密码的照样按凭据存，没声明过的普通变量不受连累。"""
        fid = self.main(_approve(), _call("还没建"))
        self.pause(fid, **{NAME: PASSWORD, "账号": "li", "城市": "呼和浩特市"})
        self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {NAME: "***", "账号": "li", "城市": "呼和浩特市"})
        self.assertEqual(self.st.latest_run(fid)["resume_vars"], {"账号": "li", "城市": "呼和浩特市"})
        self.login("还没建")
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD])

    def test_paused_from_chat_before_the_sub_flow(self):
        """对话里不会执行子流程，但要认得出它声明的凭据，主流程声明成普通文本也一样。"""
        self.login()
        fid = self.main(_approve(), _call(), **{NAME: {"type": "text"}})
        with mock.patch.object(rpatools, "_RPA_SCOPE", {"ws": ""}):
            self.out = rpatools.tool_rpa_run_flow({"flow": fid, "variables": {NAME: PASSWORD, "账号": "li"}})
        self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {NAME: "***", "账号": "li"})
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD])

    def test_plain_text_left_by_the_old_version_is_masked_after_the_next_run(self):
        self.login()
        fid = self.main(_approve(), _call())
        self.st.record_run(fid, {"status": "waiting", "run_id": "old", "paused_node_index": 1, "steps": [],
                                 "input_vars": {NAME: PASSWORD, "账号": "li"}, "resume_vars": {NAME: PASSWORD, "账号": "li"}})
        self.resume(fid)
        self.assertEqual(self.nowhere(fid)[0]["input_vars"], {NAME: "***", "账号": "li"})
        self.assertEqual(self.typed, [PASSWORD])

    def test_typed_by_the_main_flow_itself_is_hidden_from_receipts(self):
        """主流程自己的打字步骤用到子流程声明的密码：说明里抹掉。交给下一步的回执和以前一样，不改。"""
        self.login()
        step = {"id": "t", "kind": "desktop.type", "risk": "low", "params": {"value": "${%s}" % NAME},
                "success_check": {"not_empty": True}, "on_error": "abort"}
        fid = self.main(step, dict(_type_step("${last_output}", "next")), _approve(), dict(step, id="t2"), _call())
        with mock.patch.object(self, "_execute", lambda node, run_tool_fn=None: self.typed.append(str(node["params"].get("value") or node["params"]["text"]))
                               or {"status": "succeeded", "detail": "输入“%s”" % self.typed[-1], "output": "输入“%s”" % self.typed[-1]}):
            self.pause(fid)
            self.nowhere(fid)
            self.resume(fid)
        self.assertEqual(self.typed, [PASSWORD, "输入“%s”" % PASSWORD, PASSWORD, PASSWORD])
        self.nowhere(fid)


class TestBrowserReceipt(_Case):
    """浏览器打字的真实回执会带上打进去的字。这里走真的步骤执行，只把最底下的工具换成替身。"""

    def through_browser(self, node, run_tool_fn=None):
        def tool(name, args):
            self.typed.append(args["text"])
            return "已往当前光标所在的框输入：%s。接着可 read / collect 看结果。" % args["text"], {}
        return actions.execute_step(node, run_tool_fn=tool)

    def test_password_typed_in_the_browser_is_not_in_the_step_record(self):
        for secret in (PASSWORD, "长" * 300):  # 回执只留前 200 字，长密码不能剩下半截
            with self.subTest(len(secret)), mock.patch.object(self, "_execute", self.through_browser):
                self.typed.clear()
                fid = self.make(steps=[_type_step("${账号}", "user"), _type_step("${%s}" % NAME), _approve(), _type_step("${%s}" % NAME, "again")])
                self.pause(fid, **{NAME: secret, "账号": "li"})
                steps = self.nowhere(fid, secret, secret[:8])[-1]["steps"]
                self.assertIn("输入：li。", steps[0]["detail"], "普通文字照旧写进回执")
                self.assertIn("输入：***。", steps[1]["detail"])
                self.resume(fid)
                self.nowhere(fid, secret, secret[:8])
                self.assertEqual(self.typed, ["li", secret, secret], "打进去的还是原文")


class TestOnlyAskForWhatIsStillNeeded(_Case):
    """没有密钥、没有留底时：后面的步骤还用得到的才要用户重新填。"""
    key = None

    def asked(self, flow_id):
        return self.rpa("runs", id=flow_id)["data"][-1].get("resume_refill") or []

    def test_password_already_used_is_not_asked_for(self):
        fid = self.make(steps=[_type_step("${%s}" % NAME), _approve(), _type_step("${账号}", "user")])
        self.pause(fid)
        self.assertEqual(self.asked(fid), [])
        self.resume(fid)
        self.assertEqual(self.typed, [PASSWORD, "li"])
        self.nowhere(fid)

    def test_only_the_ones_used_later(self):
        fid = self.make(steps=[_type_step("${%s}" % NAME), _approve(), _type_step("${api_token}", "t"),
                               _type_step("${keyword}", "off") | {"disabled": True}])
        self.pause(fid, **{NAME: PASSWORD, "api_token": "tok-1", "keyword": "词"})
        self.assertEqual(self.asked(fid), ["api_token"])
        said = self.refused(fid)
        self.assertIn("「api_token」", said)
        self.assertNotIn(NAME, said)
        self.assertNotIn("keyword", said)
        self.resume(fid, api_token="tok-2")
        self.assertEqual(self.typed, [PASSWORD, "tok-2"])
        self.nowhere(fid, PASSWORD, "tok-1", "tok-2")

    def test_used_later_inside_a_sub_flow(self):
        self.st.create({"name": "登录", "variables": {NAME: {"type": "credential"}}, "steps": [_type_step("${%s}" % NAME)]})
        self.st.create({"name": "外层", "variables": {}, "steps": [_call()]})
        fid = self.make(variables={"账号": {"type": "text"}}, steps=[_approve("a"), _approve("b"), _call("外层")])
        self.pause(fid)
        self.assertEqual(self.asked(fid), [NAME])
        self.assertIn("「%s」" % NAME, self.refused(fid))
        self.resume(fid, "waiting", **{NAME: "重新填的"})
        self.assertEqual(self.asked(fid), [NAME], "又停下来，还是没有留底")
        self.resume(fid, **{NAME: "重新填的"})
        self.assertEqual(self.typed, ["重新填的"])
        self.nowhere(fid, PASSWORD, "重新填的")

    def test_asks_for_all_when_a_later_sub_flow_cannot_be_read(self):
        fid = self.make(steps=[_approve(), _call("还没建")])
        self.pause(fid)
        self.assertEqual(self.asked(fid), [NAME])

    def test_list_filled_in_again_stays_a_list(self):
        self.st.create({"name": "登录", "variables": {"几个口令": {"type": "credential"}}, "steps": [_type_step("${几个口令}")]})
        fid = self.make(variables={"几个口令": {"type": "list"}}, steps=[_approve(), _call()])
        self.pause(fid, 几个口令=["甲", "乙"])
        self.assertEqual(self.asked(fid), ["几个口令"])
        self.resume(fid, 几个口令=["丙", "丁"])
        self.assertEqual(self.typed, [["丙", "丁"]])
        self.nowhere(fid, "甲", "丙")


class TestNoKey(_Case):
    key = None

    def test_nothing_is_kept_and_the_user_fills_it_again(self):
        self.write_key(json.dumps({"format": "owlagent-sealed-vault-key"}), ".vault-key.sealed.json")  # 只剩口令封存件，也算读不到
        fid = self.make()
        self.pause(fid)
        self.assertNotIn(PASSWORD, self.on_disk())
        self.assertEqual(self.rpa("runs", id=fid)["data"][-1]["resume_refill"], [NAME])
        for blank in ({}, {"input": {NAME: ""}}):
            said = self.refused(fid, **blank)
            self.assertIn("「%s」" % NAME, said)
            self.assertIn("填参卡", said)
            self.assertNotIn("账号", said, "还在的变量不用再填")
        self.assertEqual(self.typed, [], "没填之前一个字都不打")
        done = self.rpa("run", id=fid, resume=True, input={NAME: "重新填的"})
        self.assertEqual(done["data"]["status"], "succeeded", done)
        self.assertEqual(self.typed, ["li", "重新填的"])
        self.assertNotIn("重新填的", self.on_disk())
        self.assertEqual([p.name for p in self.root.glob(".vault-key*")], [".vault-key.sealed.json"], "引擎绝不自己造密钥")

    def test_credential_left_blank_is_not_asked_for(self):
        fid = self.make(steps=[_approve(), _type_step("${账号}", "user")])
        self.pause(fid, **{NAME: "", "账号": "li"})
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded")

    def test_key_in_the_root_told_by_the_backend(self):
        """便携版直接启动后端时，保险库在后端下发的数据根里，流程库在另一处。"""
        self.write_key(KEY, root=self.other_root)
        fid = self.make()
        self.pause(fid)
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, ["li", PASSWORD])


def _ask(prompt, step_id="ask"):
    return {"id": step_id, "kind": "input.request", "risk": "low", "params": {"prompt": prompt}, "success_check": {"not_empty": True}, "on_error": "abort"}


class TestAskedForAPassword(_Case):
    """流程停下来请人填：填的就叫 input。提示明显在要密码、验证码时，它也算凭据。"""

    def test_missing_answer_keeps_breakpoint_and_never_types_placeholder(self):
        fid = self.make(steps=[_ask("请填收件人"), _type_step("发给${input}")])
        paused = self.pause(fid, 账号="li")["data"]
        for value in ({}, {"input": None}, {"input": ""}, {"input": " \t　"}):
            self.assertIn("「input」", self.refused(fid, input=value))
            self.assertEqual(self.st.latest_run(fid)["run_id"], paused["run_id"])
            self.assertEqual(self.typed, [])
        shown = self.rpa("runs", id=fid, n=20)["data"][0]
        self.assertTrue(shown["steps"][-1]["input_required"])
        self.assertFalse(shown["steps"][-1]["input_secret"])
        self.assertNotIn("resume_refill", shown, "普通回答不能出现在凭据补填卡")
        self.resume(fid, input="李四")
        self.assertEqual(self.typed, ["发给李四"])

    def test_second_question_never_reuses_first_answer(self):
        fid = self.make(steps=[_ask("请填密码"), _type_step("${input}"), _ask("收件人", "next"), _type_step("${input}", "to")])
        self.pause(fid, 账号="li")
        self.resume(fid, "waiting", input=PASSWORD)
        self.assertIn("「input」", self.refused(fid))
        self.assertEqual(self.typed, [PASSWORD])
        shown = self.nowhere(fid)[1]
        self.assertFalse(shown["steps"][-1]["input_secret"])
        self.assertNotIn("input", self.st.latest_run(fid).get("resume_sealed") or {})
        self.resume(fid, input="李四")
        self.assertEqual(self.typed, [PASSWORD, "李四"])

    def test_no_answer_needed_before_next_prompt_or_at_end(self):
        steps = [_ask("可略过"), _type_step("${input}") | {"disabled": True}, _ask("请填收件人", "to"),
                 _type_step("${input}", "send"), _ask("完成了", "done")]
        fid = self.make(steps=steps)
        self.pause(fid, 账号="li")
        self.resume(fid, "waiting")
        self.assertIn("「input」", self.refused(fid))
        self.resume(fid, "waiting", input="李四")
        self.resume(fid)
        self.assertEqual(self.typed, ["李四"])

    def test_input_is_needed_inside_child_and_after_return(self):
        self.st.create({"name": "登录", "steps": [_type_step("${input}"), _ask("请填收件人")]})
        fid = self.make(steps=[_ask("请填密码"), _call(), _type_step("${input}", "to")])
        self.pause(fid, 账号="li")
        self.assertIn("「input」", self.refused(fid))
        self.resume(fid, "waiting", input=PASSWORD)
        self.assertIn("「input」", self.refused(fid))
        self.resume(fid, input="李四")
        self.assertEqual(self.typed, [PASSWORD, "李四"])
        self.nowhere(fid)

    def test_a_child_asking_first_makes_the_previous_question_optional(self):
        self.st.create({"name": "内层", "steps": [_ask("请填收件人"), _type_step("${input}")]})
        self.st.create({"name": "登录", "steps": [_call("内层")]})
        fid = self.make(steps=[_ask("可略过"), _call(), _type_step("${input}", "to")])
        self.assertFalse(self.pause(fid, 账号="li")["data"]["steps"][-1]["input_required"])
        self.resume(fid, "waiting")
        self.assertIn("「input」", self.refused(fid))
        self.resume(fid, input="李四")
        self.assertEqual(self.typed, ["李四", "李四"])

    def test_secret_question_with_english_field_names(self):
        for prompt in ("请填 API Key", "请输入user_pass", "secret_key", "请提供 accessToken", "请输入Token", "请输入OTP"):
            with self.subTest(prompt):
                fid = self.make(steps=[_ask(prompt), _type_step("${input}")])
                self.assertTrue(self.pause(fid, 账号="li")["data"]["steps"][-1]["input_secret"])
                self.resume(fid, input=PASSWORD)
                self.nowhere(fid)
        for prompt in ("优惠码", "邮编", "token_count", "secret_key_length", "keyword", "boarding pass"):
            self.assertFalse(runner.asks_secret(prompt), prompt)

    def test_old_pending_prompt_with_generic_text_and_previous_credential(self):
        fid = self.make(variables={"input": {"type": "credential"}}, steps=[_ask("请填写"), _type_step("${input}")])
        self.st.record_run(fid, {"status": "waiting", "run_id": "old", "paused_node_index": 1, "resume_vars": {"input": PASSWORD},
                                 "steps": [{"id": "ask", "kind": "input.request", "detail": "等待人工输入：请填写"}]})
        shown = self.rpa("runs", id=fid)["data"][-1]
        self.assertTrue(shown["steps"][-1]["input_secret"])
        self.assertTrue(shown["steps"][-1]["input_required"])
        self.assertNotIn("resume_refill", shown)
        self.assertNotIn(PASSWORD, self.out)
        self.assertIn("「input」", self.refused(fid))
        self.resume(fid, input="另一次回答")
        self.assertEqual(self.typed, ["另一次回答"])
        self.nowhere(fid, PASSWORD, "另一次回答")

    def test_secret_question_detected_before_prompt_is_shortened(self):
        fid = self.make(steps=[_ask("${提示}"), _type_step("${input}")])
        paused = self.pause(fid, 提示="请先核对账号，" * 25 + "输入验证码")["data"]
        self.assertTrue(paused["steps"][-1]["input_secret"])
        self.assertTrue(paused["steps"][-1]["input_required"])
        self.resume(fid, input="  " + PASSWORD + "  ")
        self.assertEqual(self.typed, ["  " + PASSWORD + "  "])
        self.nowhere(fid)

    def test_password_filled_in_while_paused(self):
        for prompt in ("请输入登录密码", "短信验证码是多少"):
            with self.subTest(prompt):
                self.typed.clear()
                fid = self.make(steps=[_ask(prompt), _type_step("${input}"), _approve(), _type_step("${input}", "again")])
                self.pause(fid, 账号="li")
                self.resume(fid, "waiting", input=PASSWORD)
                self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {"input": "***", "账号": "li"})
                self.assertIn("input", self.st.latest_run(fid)["resume_sealed"])
                self.resume(fid)
                self.nowhere(fid)
                self.assertEqual(self.typed, [PASSWORD, PASSWORD])

    def test_ordinary_answers_stay_as_they_are(self):
        fid = self.make(steps=[_ask("请填收件人"), _type_step("${input}"), _approve(), _type_step("${input}", "again")])
        self.pause(fid, 账号="li")
        self.resume(fid, "waiting", input="张三")
        self.assertEqual(self.st.latest_run(fid)["resume_vars"], {"input": "张三", "账号": "li"})
        self.assertNotIn("resume_sealed", self.st.latest_run(fid))
        self.resume(fid)
        self.assertEqual(self.typed, ["张三", "张三"])

    def test_the_last_question_decides(self):
        fid = self.make(steps=[_ask("请输入登录密码"), _type_step("${input}"), _ask("请填收件人", "who"), _type_step("${input}", "to"), _approve(), _type_step("${账号}", "z")])
        self.pause(fid, 账号="li")
        self.resume(fid, "waiting", input=PASSWORD)
        self.resume(fid, "waiting", input="张三")
        self.assertEqual(self.nowhere(fid)[-1]["input_vars"], {"input": "张三", "账号": "li"})
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD, "张三", "li"])

    def test_declared_as_a_credential_and_asked_for_on_the_way(self):
        """声明成凭据、但由前面的步骤请人填：开跑前没有不算缺。用在请人填之前的，照旧算缺。"""
        declared = {"input": {"type": "credential"}}
        fid = self.make(variables=declared, steps=[_ask("请填一下"), _type_step("${input}"), _approve(), _type_step("${input}", "again")])
        self.assertEqual(self.rpa("run", id=fid)["data"]["status"], "waiting")
        self.resume(fid, "waiting", input=PASSWORD)
        self.nowhere(fid)
        self.resume(fid)
        self.nowhere(fid)
        self.assertEqual(self.typed, [PASSWORD, PASSWORD])
        for steps in ([_type_step("${input}"), _ask("请填一下")], [_ask("请填一下") | {"disabled": True}, _type_step("${input}")]):
            got = self.rpa("run", id=self.make(variables=declared, steps=steps))["data"]
            self.assertEqual((got["status"], "还缺凭据 「input」" in got["error"]), ("failed", True), got)

    def test_key_changed_before_the_next_question(self):
        """后面会先请人重新填 input，旧的那个用不到：解不开也不要用户再填一遍。"""
        steps = [_ask("请输入登录密码"), _type_step("${input}"), _approve(), _ask("请填收件人", "who"), _type_step("${input}", "to")]
        fid = self.make(steps=steps)
        self.pause(fid, 账号="li")
        self.resume(fid, "waiting", input=PASSWORD)
        self.write_key(OTHER_KEY)
        self.assertNotIn("resume_refill", self.rpa("runs", id=fid)["data"][-1])
        self.resume(fid, "waiting")
        self.assertIn("「input」", self.refused(fid), "正停在请人填收件人，没填就点继续：照旧拦下，不能把 ${input} 几个字打出去")
        self.resume(fid, input="张三")
        self.assertEqual(self.typed, [PASSWORD, "张三"])

    def test_key_changed_and_the_old_answer_is_still_needed(self):
        """重新请人填之前就要用、或者那一步可能被跳过的，照旧请用户重新填。"""
        self.st.create({"name": "登录", "variables": {}, "steps": [_type_step("${input}")]})
        maybe = {"id": "if", "kind": "condition.if", "risk": "low", "params": {"actual": "a", "check": "equals", "value": "b"}, "success_check": {"not_empty": True}, "on_error": "abort"}
        who, use = _ask("请填收件人", "who"), _type_step("${input}", "to")
        for name, rest, needed in (
            ("先用再问", [use, who], True), ("子流程里先用", [_call(), who], True), ("条件不满足就跳过那一问", [maybe, who, use], True),
            ("那一问禁用了", [who | {"disabled": True}, use], True), ("先问再调子流程", [who, _call()], False), ("条件管的是别的步骤", [maybe, _type_step("${账号}", "z"), who, use], False),
        ):
            with self.subTest(name):
                self.write_key(KEY)
                fid = self.make(steps=[_ask("请输入登录密码"), _type_step("${input}"), _approve(), *rest])
                self.pause(fid, 账号="li")
                self.resume(fid, "waiting", input=PASSWORD)
                self.write_key(OTHER_KEY)
                self.assertEqual(self.rpa("runs", id=fid)["data"][-1].get("resume_refill"), ["input"] if needed else None)

    def test_left_by_the_old_version(self):
        """旧记录里填过的密码是明文：看历史时遮住，再跑一次就从磁盘上换掉。同一条记录的别的变量不动。"""
        fid = self.make(steps=[_ask("请输入登录密码"), _type_step("${input}"), _approve(), _type_step("${input}", "again")])
        self.st.record_run(fid, {"status": "waiting", "run_id": "old", "paused_node_index": 1, "input_vars": {"账号": "li"}, "resume_vars": {"账号": "li"},
                                 "steps": [{"id": "ask", "kind": "input.request", "detail": "等待人工输入：请输入登录密码"}]})
        self.st.record_run(fid, {"status": "waiting", "run_id": "old", "paused_node_index": 3, "steps": [{"id": "ok", "kind": "approval.request", "detail": "等待人工审批"}],
                                 "input_vars": {"input": PASSWORD, "账号": "li"}, "resume_vars": {"input": PASSWORD, "账号": "li"}})
        self.rpa("runs", id=fid, n=20)
        self.assertNotIn(PASSWORD, self.out)
        self.resume(fid)
        self.assertEqual(self.typed, [PASSWORD])
        self.assertEqual([r["input_vars"].get("input") for r in self.nowhere(fid)], [None, "***", "***"])


class TestKeyChanged(_Case):
    def test_asks_again_when_it_cannot_be_opened(self):
        fid = self.make()
        self.pause(fid)
        self.write_key(OTHER_KEY)
        shown = self.rpa("runs", id=fid)["data"][-1]
        self.assertEqual(shown["resume_refill"], [NAME], "看历史时就知道要重新填")
        self.assertIn("「%s」" % NAME, self.refused(fid))
        self.write_key(KEY)
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded", "钥匙换回来，断点还在")

    def test_ciphertext_is_bound_to_its_run_and_name(self):
        sealed, refill = resume_seal.seal(self.root, "run-1", {NAME: PASSWORD})
        self.assertEqual(refill, [])
        self.assertEqual(resume_seal.unseal(self.root, "run-1", sealed), ({NAME: PASSWORD}, []))
        self.assertEqual(resume_seal.unseal(self.root, "run-2", sealed), ({}, [NAME]))
        self.assertEqual(resume_seal.unseal(self.root, "run-1", {"账号": sealed[NAME]}), ({}, ["账号"]))
        for bad in ("v2" + sealed[NAME][2:], sealed[NAME][:-1] + ("0" if sealed[NAME][-1] != "0" else "1"), "乱写的", 5):
            self.assertEqual(resume_seal.unseal(self.root, "run-1", {NAME: bad}), ({}, [NAME]))


class TestOldRecords(_Case):
    """旧版本把密码明文存在 resume_vars 里。"""

    def old_record(self, fid):
        self.st.record_run(fid, {"status": "waiting", "run_id": "old", "paused_node_index": 1, "steps": [], "input_vars": {NAME: "***"},
                                 "resume_vars": {NAME: PASSWORD, "账号": "li"}})
        self.assertIn(PASSWORD, self.on_disk())

    def test_resumes_then_the_plain_text_is_gone(self):
        fid = self.make()
        self.old_record(fid)
        self.rpa("runs", id=fid)
        self.assertNotIn(PASSWORD, self.out, "看历史、导出都不带出去")
        self.assertEqual(self.rpa("run", id=fid, resume=True)["data"]["status"], "succeeded")
        self.assertEqual(self.typed, ["li", PASSWORD])
        self.assertNotIn(PASSWORD, self.on_disk())
        self.assertEqual(self.st.last_runs(fid)[0]["input_vars"], {NAME: "***"}, "记录的其他内容不动")

    def test_gone_when_the_flow_is_run_again_or_stopped(self):
        for ending in ("重新执行", "被停止"):
            with self.subTest(ending):
                fid = self.make()
                self.old_record(fid)
                self.rpa("record-stopped", id=fid, run={"status": "failed", "not_started": True})
                self.assertIn(PASSWORD, self.on_disk(), "没跑起来不算，断点要留着")
                if ending == "重新执行":
                    self.pause(fid)
                else:
                    self.rpa("record-stopped", id=fid, run={"status": "stopped"})
                self.assertNotIn(PASSWORD, self.on_disk())


if __name__ == "__main__":
    unittest.main()
