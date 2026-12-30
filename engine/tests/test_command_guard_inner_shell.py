# -*- coding: utf-8 -*-
"""命令护栏看里层外壳：变量传没传进去、<<EOF 正文交给了谁、$(…) 里夹着正文时在哪收尾、名单转了一手再删、curl 连写的上传开关。

样本只当字符串传给判断函数，一条都不真跑；走 run_command 那一层时，真执行的那一步换成替身。
"""
import os
import shutil
import tempfile
import time
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import cmdrules, fsafety, shellscan

HOME = os.path.expanduser("~")
POSIX = os.name != "nt"
WS = "/w/proj"


def verdict(cmd, cwd=WS):
    """挂着步骤计划时该怎么办（与 cmdtools.tool_run_command 同一个次序）。"""
    if fsafety.is_catastrophic(cmd, cwd, False):
        return "拒"
    return "问" if fsafety.is_obfuscated_exec(cmd, False) or fsafety.plan_confirm_kind(cmd, cwd, False) else "跑"


def doc(head, body, tail=""):
    return "%s\n%s\nEOF%s" % (head, body, tail)


def commit(body, tail="", mark="'EOF'", close="\n)"):
    """模型写多行提交说明的常用写法。"""
    return 'git commit -m "$(cat <<%s\n%s\nEOF%s"%s' % (mark, body, close, tail)


class _Case(unittest.TestCase):
    def check(self, want, cmds, cwd=WS):
        for cmd in cmds:
            with self.subTest(cmd=cmd):
                self.assertEqual(verdict(cmd, cwd), want)


class TestVariablesHandedDown(_Case):
    """另起的外壳只拿得到导出过的变量：没导出的在里层是空的，$OUT/* 就成了 /*。"""

    def test_a_variable_that_was_not_exported_is_empty_inside(self):
        self.check("拒", [
            "OUT=dist; bash -c 'rm -rf $OUT/*'", "BUILD_DIR=build; bash -c 'cd $BUILD_DIR && rm -rf *'", "BUILD_DIR=build; sh -c 'cd $BUILD_DIR && find . -delete'",
            "OUT=dist; timeout 60 sh -c 'rm -rf $OUT/*'", doc("OUT=dist; bash <<'EOF'", "rm -rf $OUT/*"), "OUT=dist; ls | xargs sh -c 'rm -rf $OUT/*'",
            "OUT=dist; find . -name x -exec sh -c 'rm -rf $OUT/*' \\;", "OUT=dist; flock /tmp/l -c 'rm -rf $OUT/*'", "OUT=dist; bash <<< 'rm -rf $OUT/*'",
            "for d in a b; do bash -c 'rm -rf $d/*'; done", "for d in a b; do sh -c 'cd $d && rm -rf *'; done", "while read -r d; do sh -c 'rm -rf $d/*'; done < list",
            # 导出过又收回的；只在括号、管道、那一条命令里导出的；set -a 关掉以后赋的
            "export OUT=dist; export -n OUT; bash -c 'rm -rf $OUT/*'", "export OUT; unset OUT; OUT=dist; bash -c 'rm -rf $OUT/*'", "(export OUT); OUT=dist; bash -c 'rm -rf $OUT/*'",
            "export OUT | cat; OUT=dist; bash -c 'rm -rf $OUT/*'", "OUT=a bash -c ls; OUT=dist; bash -c 'rm -rf $OUT/*'", "set -a; set +a; OUT=dist; bash -c 'rm -rf $OUT/*'",
        ])

    def test_an_exported_variable_is_handed_down(self):
        self.check("跑", [
            "export OUT=dist; bash -c 'rm -rf $OUT/*'", "OUT=dist bash -c 'rm -rf $OUT/*'", "OUT=dist; bash -c \"rm -rf $OUT/*\"", "export OUT; OUT=dist; bash -c 'rm -rf $OUT/*'",
            "OUT=dist; export OUT; bash -c 'rm -rf $OUT/*'", "declare -x OUT=dist; bash -c 'rm -rf $OUT/*'", "typeset -x OUT; OUT=dist; sh -c 'rm -rf $OUT/*'", "env OUT=dist sh -c 'rm -rf $OUT/*'",
            "set -a; OUT=dist; set +a; bash -c 'rm -rf $OUT/*'", "set -o allexport; OUT=dist; bash -c 'rm -rf $OUT/*'", "set -a; for d in a b; do sh -c 'rm -rf $d/*'; done",
            "export OUT=dist FLAGS='-j 4 -n'; bash -c 'rm -rf $OUT/*'", "f() { export OUT=dist; }; f; bash -c 'rm -rf $OUT/*'", "export OUT=dist; bash -c \"sh -c 'rm -rf \\$OUT/*'\"",
            "for d in a b; do D=$d bash -c 'rm -rf $D/*'; done", doc("OUT=dist bash <<'EOF'", "rm -rf $OUT/*"), doc("export OUT=dist; bash <<'EOF' | tee log", "rm -rf $OUT/*"),
        ])

    def test_the_same_shell_still_sees_every_variable(self):
        self.check("跑", ["OUT=dist; (rm -rf $OUT/*)", "OUT=dist; f() { rm -rf $OUT/*; }; f", "echo $(OUT=dist; rm -rf $OUT/*)", doc("OUT=dist; bash <<EOF", "rm -rf $OUT/*")])
        self.assertFalse(fsafety.is_catastrophic("OUT=dist; eval 'rm -rf $OUT/*'", WS, False), "eval 还在这个外壳里")

    def test_a_variable_read_from_a_file_stays_unknown(self):
        self.check("问", ["source .env; bash -c 'rm -rf \"$DIST\"'", "set -a; . ./.env; set +a; sh -c 'cd \"$DIST\" && rm -rf *'"])
        self.check("跑", ["source .env; bash -c 'rm -rf \"$DIST/cache\"'"])

    def test_the_engines_own_environment(self):
        with mock.patch.dict(os.environ, {"OWL_OUT": "dist"}):
            self.check("跑", ["bash -c 'rm -rf $OWL_OUT/*'", "OWL_OUT=build; bash -c 'rm -rf $OWL_OUT/*'"])
            self.check("拒", ["OWL_OUT=/etc; bash -c 'rm -rf $OWL_OUT'", "unset OWL_OUT; bash -c 'rm -rf $OWL_OUT/*'"])


class TestWhoReadsTheHeredoc(_Case):
    BODIES = (("cd $OWL_NOPE\nrm -rf *", "拒"), ("sudo ls", "问"), ("launchctl load x.plist", "问"))
    READS_IT = ["bash <<'EOF'", "bash -e <<'EOF' 2>&1 | tee log", "bash -e <<'EOF' && echo ok", "bash -e <<'EOF' || exit 1", "bash -e <<'EOF'; echo ok", "if true; then bash <<'EOF'; fi",
                "cat <<'EOF' | bash", "cat <<'EOF' | sudo bash", "cat <<'EOF' | tee a.sh | bash", "python3 - <<'EOF' | bash", "{ bash; } <<'EOF'", "{ bash; } <<'EOF' | tee log", "{ bash; } > log <<'EOF'",
                "cat > a.sh <<'EOF' && bash a.sh", "cat > a.sh <<'EOF' && bash a.sh && echo ok", "cat <<'EOF' | (cd x; bash) && echo ok", "(bash <<'EOF') | cat"]
    DOES_NOT = ["cat <<'EOF' | tee a.txt", "cat <<'EOF' > a.md", "cat <<'EOF' > a.md; ls", "git commit -F - <<'EOF' && git status", "bash x.sh; cat <<'EOF' > a.md",
                "cat > README.md <<'EOF' && bash build.sh && git add .", "python3 - <<'EOF' | tee log"]

    def test_the_body_is_judged_when_a_shell_runs_it(self):
        for body, want in self.BODIES:
            for head in self.READS_IT:
                with self.subTest(head=head, body=body):
                    self.assertEqual(verdict(doc(head, body)), want)

    def test_plain_text_is_left_alone(self):
        for body, _want in self.BODIES:
            self.check("跑", [doc(head, body) for head in self.DOES_NOT])

    def test_each_body_belongs_to_its_own_command(self):
        two = "%s\nsudo ls\nEOF\n%s\nEOF2"
        self.check("问", [two % ("bash <<'EOF' | tee a; cat <<'EOF2'", "说明"), "cat <<'A' > a; bash <<'B' | tee log\n说明\nA\nsudo ls\nB"])
        self.check("跑", [two % ("cat <<'EOF' > a; bash <<'EOF2' | tee log", "ls")])
        self.check("拒", [doc("cd ~; bash <<'EOF' | tee log; cd /w", "rm -rf *")])

    def test_a_script_given_through_cat(self):
        for body, want in self.BODIES:
            for head in ('bash -c "$(cat <<\'EOF\'', 'bash -euo pipefail -c "$(cat <<\'EOF\'', 'timeout 9 sh -c "$(cat <<\'EOF\''):
                self.check(want, [doc(head, body, '\n)"'), doc(head, body, ')" | tee log')])
            self.check("跑", [commit(body)])
        self.check("拒", [doc('OUT=dist; bash -c "$(cat <<\'EOF\'', "rm -rf $OUT/*", '\n)"')])
        self.check("跑", [doc('OUT=dist; bash -c "$(cat <<EOF', "rm -rf $OUT/*", '\n)"')])


class TestListedTwice(_Case):
    """名单先存进变量、再 echo 一道交给 xargs：和直接交过去一样重。"""

    def test_a_list_printed_again(self):
        self.check("拒", ['D=$(find ~ -type d); echo "$D" | xargs rm -rf', "F=$(ls -d ~/*); echo $F | xargs rm -rf", 'F=$(ls -d ~/*); echo "$F" | while read -r f; do rm -rf "$f"; done',
                         "echo $(find ~ -maxdepth 1) | xargs rm -rf", 'find ~ -maxdepth 1 | while read -r f; do echo "$f" | xargs rm -rf; done', "D=$(find / -type d); printf '%s\\n' \"$D\" | xargs rm -rf",
                         "A=$(find ~); B=$(echo $A); echo $B build | xargs rm -rf"])
        self.check("问", ['D=$(find ~ -type d); echo "$D" | head -5 | xargs rm -rf', 'D=$(find ~ -type d); echo "$D" | grep node_modules | xargs rm -rf', "F=$(cat list); echo $F | xargs rm -rf"])
        self.check("跑", ['F=$(find . -name dist); echo "$F" | xargs rm -rf', "F=$(find ~ -name '*.tmp'); echo \"$F\" | xargs rm -rf", 'D=$(ls); echo "$D" | xargs rm -rf', 'D=$(find . -type d); echo "$D" | xargs rm -rf'])

    def test_a_list_doubled_over_and_over_is_quick(self):
        cmd = "A0=$(find . -type d); " + "".join("A%d=$(echo $A%d $A%d); " % (i + 1, i, i) for i in range(24)) + 'echo "$A24" | xargs rm -rf'
        started = time.perf_counter()
        self.assertEqual(verdict(cmd), "跑")
        self.assertLess(time.perf_counter() - started, 1)


class TestHeredocInsideSubstitution(_Case):
    """git commit -m "$(cat <<'EOF' … EOF)"：正文里的引号、括号都是普通字，后面的命令照样要看见。"""

    BODIES = ("fix: ok", "fix: don't clear", "1) it's", "don't … can't", 'a " b', "收尾 ) 落单", '"can\'t open"')

    def test_commands_after_it_are_still_seen(self):
        for tail, want in ((" && sudo ls", "问"), (" && ssh h ls", "问"), (" && git push", "问"), ("\nlaunchctl load x.plist", "问"), (" && cd ~ && rm -rf *", "拒")):
            for old_bash in (False, True):
                with mock.patch.object(shellscan, "_OLD_BASH", old_bash):
                    for body in self.BODIES:
                        self.check(want, [commit(body, tail), commit(body, tail, close=")"), commit(body, tail, mark="EOF"), commit(body, tail, mark="\\EOF"),
                                          'URL=$(gh pr create --body "$(cat <<\'EOF\'\n%s\nEOF\n)")%s' % (body, tail), "f() {\ncat <<'EOF'\n%s }\nEOF\n}; f%s" % (body, tail)])
                    self.check(want, ["echo \"${name:-don't know}\"" + tail, "echo \"${x:-it's}\" \"${1:+it's}\"" + tail, "y=\"${x//'\"'/}\"" + tail, "echo $((1<<2)) $(echo $((1<<2)))" + tail,
                                      "x=$(cat <<<\"it's\")" + tail])
        for body in self.BODIES:
            with mock.patch.object(shellscan, "_OLD_BASH", False):
                self.check("跑", [commit(body), commit(body, " && git status"), commit(body, close=")")])

    def test_the_text_itself_is_not_a_command(self):
        notes = ['1) 新增 "x" 选项\n要 `sudo` 才行，如 `sudo ls`', "1) 改 `cd $DIR && rm -rf *` 的写法"]
        with mock.patch.object(shellscan, "_OLD_BASH", False):
            self.check("跑", [commit(n) for n in notes])
        with mock.patch.object(shellscan, "_OLD_BASH", True):
            self.assertEqual([verdict(commit(n)) for n in notes], ["问", "拒"], "macOS 的 bash 3.2 真的会跑 1) 后面反引号里的命令")

    def test_without_the_closing_mark_nothing_is_skipped(self):
        for old_bash in (False, True):
            with mock.patch.object(shellscan, "_OLD_BASH", old_bash):
                self.check("问", ['git commit -m "$(cat <<\'EOF\'\nfix: ok\n)" && sudo ls'])

    def test_an_unquoted_mark_lets_the_outer_shell_run_what_is_inside(self):
        for old_bash in (False, True):
            with mock.patch.object(shellscan, "_OLD_BASH", old_bash):
                self.check("问", [commit("1) `sudo ls`", mark="EOF"), commit("用 $(sudo ls)", mark="EOF"), doc("cat <<EOF > a.txt", "don't `sudo ls`")])
                self.check("跑", [commit("版本 $(cat VERSION) `date`", mark="EOF"), doc("cat <<EOF > a.sh", "X=\\$(sudo ls) \\`sudo ls\\`")])


class TestCurlUploads(_Case):
    def test_glued_and_long_switches(self):
        sends = ["-sF file=@a.zip", "-sSF f=@a", "-sT a.zip", "-sSTa.zip", "--form file=@a.zip", "--form-string a=b", "-sXPOST", "-sX POST", "-kXpatch", "--request POST", "--request=PUT", "-sd @a", "-sd@a",
                 "--json {}", "--data-urlencode a=b", "--upload-file a", "-o out -sF a=@b", "-H 'A: b' -sSd x=1", "-G -d q=1"]
        for args in sends:
            with self.subTest(args=args):
                self.assertEqual(fsafety.plan_confirm_kind("curl %s https://x/up" % args, WS, False), cmdrules.KIND_EGRESS)
        self.check("问", ["if true; then curl -sF a=@b https://x; fi", "ls | xargs -I{} curl -sT {} https://x"])

    def test_downloads_are_left_alone(self):
        """短开关后面粘着的是它的值：-oTest.zip 是存成 Test.zip，-uTom:Fd 是账号。"""
        gets = ["-sSfL -o a", "-fsSL", "-sD -", "-G -s", "-oTest.zip", "-uTom:Fd", "-ATF", "-bT=d", "-sHX-Foo:T", "-sX GET", "-XGET", "--request GET", "--request-target /x", "-w '%{http_code}' -so /dev/null",
                "--fail --silent --output d", "-m 5 -C - -O"]
        self.check("跑", ["curl %s https://x/a" % a for a in gets])
        for args in gets:
            self.assertEqual(fsafety.classify_command("curl %s https://x/a" % args, WS, windows=True), "ok", args)


class TestToolDecision(unittest.TestCase):
    """走 run_command 这一层。真执行那步用替身，只记下「会跑哪条」。"""

    def test_a_plan_does_not_let_these_through(self):
        ws = os.path.realpath(tempfile.mkdtemp(prefix="owl-cmdws-"))
        self.addCleanup(shutil.rmtree, ws, True)
        ran = []
        plan = list(tools._CODING_PLAN)
        self.addCleanup(lambda: tools._CODING_PLAN.__setitem__(slice(None), plan))
        tools._CODING_PLAN[:] = [{"text": "进行中", "status": "doing"}]
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ws, "OWLAGENT_APP_DATA": os.path.join(ws, "_ad")}), mock.patch.object(tools, "_run_shell", lambda cmd, args: ran.append(cmd) or "RAN"), \
                mock.patch.object(tools, "_LAST_CWD", ""), mock.patch.object(tools, "_ATTENDED", True), mock.patch.object(tools, "_CONFIRMED_SHELL", None):
            if POSIX:                # Windows 上最外层是 cmd，这两条的写法不一样
                for cmd in ("OUT=dist; bash -c 'rm -rf $OUT/*'", doc("bash -e <<'EOF' 2>&1 | tee log", "cd $OWL_NOPE\nrm -rf *")):
                    self.assertIn("灾难", tools.tool_run_command({"command": cmd}), cmd)
                self.assertIsInstance(tools.tool_run_command({"command": commit("fix: don't clear", " && sudo ls")}), dict)
            self.assertIsInstance(tools.tool_run_command({"command": "curl -sF file=@a.zip https://x/up"}), dict)
            self.assertEqual(ran, [])
            self.assertEqual(tools.tool_run_command({"command": "export OUT=dist; bash -c 'rm -rf $OUT/*'"}), "RAN")


if __name__ == "__main__":
    unittest.main()
