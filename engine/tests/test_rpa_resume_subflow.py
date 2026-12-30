# -*- coding: utf-8 -*-
"""流程停在子流程里，点「继续」要回到停下来的那一步：子流程剩下的、外层剩下的依次跑完，一步不漏，也不重做。
某一步获批，只对那一层的那一步有效。"""
import unittest
from unittest import mock

from owlagent_engine.rpa import store
from tests.test_rpa_resume_secret import NAME, OTHER_KEY, PASSWORD, _approve, _call, _Case, _type_step


def _say(text):
    return _type_step(text, text)


def _high(text, step_id="act"):
    return {**_type_step(text, step_id), "risk": "high", "idempotency_key": text}


class TestSubFlow(_Case):
    def flow(self, name, *steps, **variables):
        return self.st.create({"name": name, "variables": variables, "steps": list(steps)})["id"]

    def go(self, flow_id, *statuses):
        """执行一次，再一直点继续；每一次的结果都要对得上。"""
        for i, status in enumerate(statuses):
            got = self.rpa("run", id=flow_id, input={}, **({"resume": True} if i else {}))
            self.assertEqual((got.get("data") or {}).get("status"), status, got)

    def test_goes_back_to_the_step_it_stopped_at(self):
        self.flow("登录", _say("子1"), _approve(), _say("子3"))
        fid = self.flow("外层", _call(), _say("父2"), _say("父3"))
        self.go(fid, "waiting", "succeeded")
        self.assertEqual(self.typed, ["子1", "子3", "父2", "父3"])

    def test_two_levels_down_and_more_than_one_stop(self):
        self.flow("里", _say("里1"), _approve(), _say("里3"), _approve("ok2"))
        self.flow("中", _say("中1"), _call("里"), _say("中3"), _approve("ok3"))
        fid = self.flow("外层", _say("父1"), _call("中"), _say("父3"))
        self.go(fid, "waiting", "waiting", "waiting", "succeeded")
        self.assertEqual(self.typed, ["父1", "中1", "里1", "里3", "中3", "父3"])

    def test_same_sub_flow_called_twice(self):
        self.flow("登录", _say("子1"), _approve(), _say("子3"))
        fid = self.flow("外层", _call(), _say("父2"), _call(step_id="again"))
        self.go(fid, "waiting", "waiting", "succeeded")
        self.assertEqual(self.typed, ["子1", "子3", "父2", "子1", "子3"])

    def test_name_of_the_sub_flow_came_from_an_earlier_step(self):
        """续跑时上一步的回执已经没有了，按停下来时记的那个流程找。"""
        self.flow("已填写", _say("子1"), _approve(), _say("子3"))
        fid = self.flow("外层", _say("父1"), _call("${last_output}"), _say("父3"))
        self.go(fid, "waiting", "succeeded")
        self.assertEqual(self.typed, ["父1", "子1", "子3", "父3"])

    def test_approval_covers_only_that_step(self):
        """子流程第 2 步和外层第 2 步，位置、编号、幂等键都一样，也要各批各的。"""
        self.flow("登录", _say("子1"), _high("提交"))
        fid = self.flow("外层", _call(), _high("提交"), _say("父3"))
        # 幂等键相同时，第二次会直接复用第一次的回执，看不出批没批，所以不让它写回执
        off = mock.patch.object(store.FlowStore, "successful_receipt", return_value=None)
        off.start()
        self.addCleanup(off.stop)
        self.go(fid, "waiting", "waiting")
        self.assertEqual(self.typed, ["子1", "提交"], "外层那一步还没批准，不能执行")
        self.go_on(fid, "succeeded")
        self.assertEqual(self.typed, ["子1", "提交", "提交", "父3"])

    def go_on(self, flow_id, status):
        self.assertEqual(self.rpa("run", id=flow_id, resume=True)["data"]["status"], status, self.out)

    def test_password_is_asked_again_only_if_still_needed(self):
        secret = {NAME: {"type": "credential"}}
        for rest, needed in (([_type_step("${%s}" % NAME, "again")], True), ([_say("子3")], False)):
            with self.subTest(needed=needed):
                self.typed.clear()
                self.write_key("ab" * 32)
                self.flow("登录%s" % needed, _type_step("${%s}" % NAME), _approve(), *rest, **secret)
                fid = self.flow("外层%s" % needed, _call("登录%s" % needed), _say("父2"), **secret)
                self.pause(fid, **{NAME: PASSWORD})
                self.write_key(OTHER_KEY)
                if needed:
                    self.assertIn(NAME, self.refused(fid))
                    self.resume(fid, **{NAME: PASSWORD})
                else:
                    self.resume(fid)
                self.assertEqual(self.typed, [PASSWORD, PASSWORD if needed else "子3", "父2"])
                self.nowhere(fid)

    def test_cannot_go_back(self):
        """接不上的如实说，请用户重新执行；绝不跳着跑还报成功。"""
        for change, why in ((lambda fid, _sub: self.forget_where(fid), "旧版本没有记下"), (lambda _fid, sub: self.st.delete(sub), "找不到了")):
            with self.subTest(why):
                self.typed.clear()
                sub = self.flow(why, _say("子1"), _approve(), _say("子3"))
                fid = self.flow("外层" + why, _call(why), _say("父2"), _say("父3"))
                self.go(fid, "waiting")
                change(fid, sub)
                self.assertIn(why, self.refused(fid))
                self.assertEqual(self.typed, ["子1"])
                self.assertEqual(self.st.last_shown(self.st.get(fid))[0]["status"], "failed", "接不上的不再显示成等着继续")

    def forget_where(self, flow_id):
        """改成旧版本的记录：没有写停在哪一层。"""
        runs = self.st.last_runs(flow_id)
        del runs[-1]["paused_in"]
        self.st._save_runs(self.st._runs_file(flow_id), runs)

    def test_old_record_with_the_same_step_ids(self):
        """旧记录靠数步数认：外层和子流程都用 s1、s2、s3 时，光看编号分不出停在哪一层。"""
        def three(name, first):
            return self.flow(name, first, _approve("s2"), _type_step(name + "3", "s3"))
        for name, stops, typed in (("内", 1, ["登录1"]), ("外", 2, ["登录1", "登录外3", "外3"])):
            with self.subTest(name):
                self.typed.clear()
                three("登录" + name, _type_step("登录1", "s1"))
                fid = three(name, _call("登录" + name, "s1"))
                self.go(fid, "waiting")
                if stops == 1:
                    self.forget_where(fid)
                    self.assertIn("旧版本", self.refused(fid))
                else:  # 旧版本从子流程里接着跑会跳步，做不出这种记录；按它从头一口气跑到外层审批的样子拼
                    self.go_on(fid, "waiting")
                    runs = self.st.last_runs(fid)
                    runs[-1]["steps"] = [{"id": "s1", "kind": "subprocess.call", "status": "succeeded", "detail": "调用子流程「登录」（3 步内联执行）"},
                                         *({"id": s, "kind": "browser.input", "status": "succeeded"} for s in ("s1", "s2", "s3")), runs[-1]["steps"][-1]]
                    self.st._save_runs(self.st._runs_file(fid), runs)
                    self.forget_where(fid)
                    self.go_on(fid, "succeeded")
                self.assertEqual(self.typed, typed)

    def test_flow_edited_while_it_was_waiting(self):
        """停着的时候改了步骤，原来的位置对不上了：一步都不做，请用户重新执行，流程卡上也要能重新执行。"""
        def outer(*steps):
            return lambda fid, _sub: self.st.update(fid, {"steps": list(steps)})
        call, one, two, three = _call(), _say("父1"), _say("父2"), _say("父3")
        changes = {
            "删掉前面一步": outer(call, two, three),
            "前面插一步": outer(_say("新"), one, call, two, three),
            "改成调别的流程": outer(one, _call("别的"), two, three),
            "停用那一步": outer(one, {**call, "disabled": True}, two, three),
            "外层改短": outer(one),
            "子流程改短": lambda _fid, sub: self.st.update(sub, {"steps": [_say("子1")]}),
            "子流程删掉前面一步": lambda _fid, sub: self.st.update(sub, {"steps": [_approve(), _say("子3")]}),
        }
        self.flow("别的", _say("别的1"))
        for i, (name, change) in enumerate(changes.items()):
            with self.subTest(name):
                self.typed.clear()
                sub = self.flow("登录%d" % i, _say("子1"), _approve(), _say("子3"))
                call["params"] = {"flow": "登录%d" % i}
                fid = self.flow(name, one, call, two, three)
                self.go(fid, "waiting")
                change(fid, sub)
                self.assertIn("流程改过", self.refused(fid))
                self.assertEqual(self.typed, ["父1", "子1"])
                self.assertEqual(self.st.last_shown(self.st.get(fid))[0]["status"], "failed")

    def test_plain_flow_edited_while_it_was_waiting(self):
        fid = self.flow("普通", _say("一"), _approve(), _say("三"), _say("四"))
        self.go(fid, "waiting")
        self.st.update(fid, {"steps": [_approve(), _say("三"), _say("四")]})
        self.assertIn("流程改过", self.refused(fid))
        self.assertEqual(self.typed, ["一"], "从第三步接着跑会漏掉「三」，还报成功")

    def test_harmless_edits_still_go_on(self):
        sub = self.flow("登录", _say("子1"), _approve(), _say("子3"))
        fid = self.flow("外层", _call(), _say("父2"))
        self.go(fid, "waiting")
        self.st.update(sub, {"name": "登录（新）"})
        self.st.update(fid, {"steps": [_call(), _type_step("父2改", "父2"), _say("父3")]})
        self.go_on(fid, "succeeded")
        self.assertEqual(self.typed, ["子1", "子3", "父2改", "父3"])

    def test_archived_sub_flow(self):
        """归档了就不跑；恢复以后从原来的地方接着跑。"""
        sub = self.flow("登录", _say("子1"), _approve(), _say("子3"))
        fid = self.flow("外层", _call())
        self.go(fid, "waiting")
        self.st.archive(sub)
        self.assertIn("归档", self.refused(fid))
        self.st.unarchive(sub)
        self.go_on(fid, "succeeded")
        self.assertEqual(self.typed, ["子1", "子3"])

    def test_password_left_blank_is_asked_for_before_going_on(self):
        """开跑时空着的密码，后面用得到：先请用户填，暂停还在，填好就接着跑；不能把 ${密码} 这几个字打出去。"""
        secret = {NAME: {"type": "credential"}}
        for name, steps in (("停在子流程里", [_call("登录1")]), ("停在外层", [_say("父1"), _approve("ok2"), _call("登录2")])):
            with self.subTest(name):
                self.typed.clear()
                first = [_say("子1"), _approve()] if len(steps) == 1 else [_say("子1")]
                self.flow("登录1" if len(steps) == 1 else "登录2", *first, _type_step("${%s}" % NAME))
                fid = self.flow(name, *steps, **secret)
                self.go(fid, "waiting")
                self.assertEqual(self.rpa("runs", id=fid, n=5)["data"][-1].get("resume_refill"), [NAME], "面板据此弹填参卡")
                self.assertIn(NAME, self.refused(fid))
                self.resume(fid, **{NAME: PASSWORD})
                self.assertEqual(self.typed[-1], PASSWORD)
                self.assertNotIn("${", "".join(self.typed))


if __name__ == "__main__":
    unittest.main()
