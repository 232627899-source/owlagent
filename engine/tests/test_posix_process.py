# -*- coding: utf-8 -*-
"""子进程这一层（全部真起进程）：
  ① 系统内部令牌：引擎启动后，同一用户的别的程序看进程环境（ps eww、/proc/<进程号>/environ）看不到它，引擎自己和子代理照旧拿得到；
  ② 命令超时：连它拉起的程序一起结束，核实过才说「已中止」；引擎被结束时不留还在跑的子进程；
  ③ 命令读不到引擎的标准输入（那里是后端发来的对话请求）；
  ④ macOS / Linux：命令由 bash 执行，查找路径补齐常见安装位置。"""
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import platforminfo, procutil

ENGINE_DIR = str(Path(__file__).resolve().parent.parent)
SECRET = "tok-" + "5c1e9b7a3d" * 3
WIN = os.name == "nt"


def _alive(pid):
    if WIN:
        out = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/NH"], capture_output=True, text=True, errors="ignore").stdout
        return str(pid) in out
    return any(p == pid and not zombie for p, _pp, _g, zombie in procutil.process_table())


def _wait(cond, seconds=8.0):
    end = time.time() + seconds
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.05)
    return bool(cond())


def _pids_in(folder, count, seconds=10.0):
    """子进程把自己的进程号写进 folder/<名字>.pid；等齐 count 个再返回。"""
    _wait(lambda: len([f for f in os.listdir(folder) if f.endswith(".pid")]) >= count, seconds)
    return [int(Path(folder, f).read_text()) for f in sorted(os.listdir(folder)) if f.endswith(".pid")]


# 三层：外壳 → python → 又一个 python。最里面那层活着就说明没收干净。
_LEAF = "import os,sys,time;open(sys.argv[1],'w').write(str(os.getpid()));time.sleep(120)"
_MIDDLE = ("import os,subprocess,sys,time;d=sys.argv[1];open(os.path.join(d,'2.pid'),'w').write(str(os.getpid()));"
           "subprocess.run([sys.executable,'-c',sys.argv[2],os.path.join(d,'3.pid')])")


class _Tmp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owl proc ")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.pids = []
        self.addCleanup(self._reap)

    def _reap(self):  # 只收拾本用例自己起的进程
        for pid in self.pids:
            if _alive(pid):
                try:
                    os.kill(pid, signal.SIGTERM if WIN else signal.SIGKILL)
                except OSError:
                    pass

    def tree_command(self):
        return subprocess.list2cmdline([sys.executable, "-c", _MIDDLE, self.tmp, _LEAF])


class TestInternalSecret(unittest.TestCase):
    def _env(self):
        return dict(os.environ, OWLAGENT_INTERNAL_TOKEN=SECRET, OWL_KEEP_ME="照旧看得到")

    def test_engine_and_subagent_still_have_it_but_nothing_else_inherits(self):
        code = ("import os,subprocess,sys\nfrom owlagent_engine import procutil as P\nP.seal_internal_secrets()\n"
                "print(P.internal_secret()==sys.argv[1], 'OWLAGENT_INTERNAL_TOKEN' in os.environ, P.engine_env().get('OWLAGENT_INTERNAL_TOKEN')==sys.argv[1],"
                " 'OWLAGENT_INTERNAL_TOKEN' in P.public_env())\n"
                "print(sys.argv[1] in subprocess.run([sys.executable,'-c','import os;print(dict(os.environ))'],capture_output=True,text=True).stdout)")
        r = subprocess.run([sys.executable, "-c", code, SECRET], env=self._env(), cwd=ENGINE_DIR, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.stdout.split(), ["True", "False", "True", "False", "False"], r.stderr)

    if not WIN:
        def _environment_of(self, pid):
            if os.path.exists("/proc/%d/environ" % pid):
                return Path("/proc/%d/environ" % pid).read_bytes().decode("utf-8", "replace")
            return subprocess.run(["/bin/ps", "eww", "-p", str(pid)], capture_output=True).stdout.decode("utf-8", "replace")

        def test_other_programs_cannot_read_it_from_the_running_engine(self):
            for args in (["chat-serve"],):
                p = subprocess.Popen([sys.executable, "-m", "owlagent_engine.cli", *args], env=self._env(), cwd=ENGINE_DIR,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                try:
                    self.assertIn(b"worker_ready", p.stdout.readline())
                    seen = self._environment_of(p.pid)
                    self.assertIn("OWL_KEEP_ME", seen, "对照：这条路确实看得到进程环境")
                    self.assertNotIn(SECRET, seen)
                finally:
                    p.stdin.close()
                    p.wait(timeout=20)
                    p.stdout.close()

        def test_control_popping_alone_is_not_enough(self):
            """对照组：只从 os.environ 里删，系统照样读得到——所以才要把那段内存抹掉。"""
            code = "import os,sys;os.environ.pop('OWLAGENT_INTERNAL_TOKEN');print('ok',flush=True);sys.stdin.read()"
            p = subprocess.Popen([sys.executable, "-c", code], env=self._env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                p.stdout.readline()
                self.assertIn(SECRET, self._environment_of(p.pid))
            finally:
                p.stdin.close()
                p.wait(timeout=20)
                p.stdout.close()


class TestWholeTree(_Tmp):
    def test_command_timeout_stops_what_it_started(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": os.path.join(self.tmp, "_ad")}):
            started = time.time()
            out = tools._run_shell(self.tree_command(), {"timeout": 5, "cwd": "."})
        self.pids = _pids_in(self.tmp, 2, 0.2)
        self.assertEqual(len(self.pids), 2, "两层程序都真起来过")
        self.assertIn("已中止", out["text"])
        self.assertLess(time.time() - started, 40)
        for pid in self.pids:
            self.assertTrue(_wait(lambda: not _alive(pid)), "超时后还在跑：%d" % pid)

    def test_linux_process_row(self):
        self.assertEqual(procutil._stat_row("4321 (a b) (c)) S 77 4321 4321 0 -1 4194304 99"), (4321, 77, 4321, False))
        self.assertEqual(procutil._stat_row("9 (sh) Z 1 5 5 0"), (9, 1, 5, True))

    def test_survivors_are_reported_honestly(self):
        def fake(cmd, **kw):
            exc = subprocess.TimeoutExpired(cmd, 5)
            exc.survivors = [4242]
            raise exc

        with mock.patch.object(tools, "_procutil_run", fake), mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp}):
            out = tools._run_shell("x", {"timeout": 5, "cwd": "."})
        self.assertIn("4242", out["text"])
        self.assertNotIn("已中止（", out["text"], "没停干净就不能说已中止")

    if not WIN:
        def test_background_children_left_by_a_dead_shell_are_found_by_group(self):
            """外壳自己先退了、后台的还在：只按父子关系找不到，要按进程组收。"""
            leaf = subprocess.list2cmdline([sys.executable, "-c", _LEAF, os.path.join(self.tmp, "a.pid")])
            p = subprocess.Popen(["/bin/sh", "-c", "%s & sleep 0.2" % leaf], start_new_session=True, stdin=subprocess.DEVNULL)
            self.pids = _pids_in(self.tmp, 1)
            p.wait(timeout=10)
            self.assertTrue(_alive(self.pids[0]))
            self.assertEqual(procutil.kill_tree(p), [])
            self.assertTrue(_wait(lambda: not _alive(self.pids[0])))

        def test_program_that_ignores_polite_request_is_forced(self):
            code = "import signal,sys,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);print('ok',flush=True);time.sleep(120)"
            p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE)
            p.stdout.readline()
            self.assertEqual(procutil.kill_tree(p, grace=0.3), [])
            self.assertEqual(p.returncode, -signal.SIGKILL)
            p.stdout.close()

        def _engine_with_child(self, start):
            code = ("import subprocess,sys,threading,time\nfrom owlagent_engine import procutil as P\nP.arm_exit_cleanup()\n"
                    "threading.Thread(target=lambda: %s, daemon=True).start()\nprint('ok',flush=True)\ntime.sleep(60)" % start)
            p = subprocess.Popen([sys.executable, "-c", code, _MIDDLE, self.tmp, _LEAF], cwd=ENGINE_DIR, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            p.stdout.readline()
            self.pids = _pids_in(self.tmp, 2)
            self.assertEqual(len(self.pids), 2)
            return p

        def test_engine_told_to_quit_takes_its_children_along(self):
            """后端多处直接给引擎发结束信号：引擎拉起的命令、剪辑要跟着停，引擎自己仍显示「被信号结束」。"""
            for start in ("P.run([sys.executable,'-c',*sys.argv[1:4]], whole_tree=True)",
                          "P.run([sys.executable,'-c',*sys.argv[1:4]], capture_output=True, bind_lifetime=True)"):
                with self.subTest(start=start):
                    for f in os.listdir(self.tmp):
                        os.unlink(os.path.join(self.tmp, f))
                    p = self._engine_with_child(start)
                    p.send_signal(signal.SIGTERM)
                    self.assertEqual(p.wait(timeout=15), -signal.SIGTERM)
                    p.stdout.close()
                    for pid in self.pids:
                        self.assertTrue(_wait(lambda: not _alive(pid)), "引擎退了它还在跑：%d" % pid)

        def test_bound_job_timeout_returns_in_time_and_leaves_nothing(self):
            started = time.time()
            with self.assertRaises(subprocess.TimeoutExpired):
                procutil.run([sys.executable, "-c", _MIDDLE, self.tmp, _LEAF], capture_output=True, bind_lifetime=True, timeout=3)
            self.assertLess(time.time() - started, 15, "孙进程握着输出管道也不能一直等")
            self.pids = _pids_in(self.tmp, 2, 0.2)
            for pid in self.pids:
                self.assertTrue(_wait(lambda: not _alive(pid)))
            self.assertEqual(procutil._ACTIVE, set(), "收完就不再记着（进程号会被别的程序用上）")

    def test_fake_process_is_never_signalled_by_number(self):
        class Fake:
            pid = os.getppid()
            killed = False

            def kill(self):
                self.killed = True

        fake = Fake()
        self.assertEqual(procutil.kill_tree(fake), [])
        self.assertTrue(fake.killed)
        procutil.track_child(fake)
        self.assertNotIn(fake.pid, procutil._ACTIVE)


class TestStdinAndShell(_Tmp):
    def _run_with_piped_stdin(self, body):
        """外层进程的标准输入里放一行「对话请求」，内层命令不许读到它。"""
        code = "import sys\nfrom owlagent_engine import tools, procutil\n%s\nprint('剩下的', sys.stdin.read().strip())" % body
        env = dict(os.environ, OWLAGENT_FS_ROOT=self.tmp, OWLAGENT_APP_DATA=os.path.join(self.tmp, "_ad"), PYTHONUTF8="1")
        r = subprocess.run([sys.executable, "-c", code], cwd=ENGINE_DIR, env=env, input="下一轮请求\n".encode("utf-8"), capture_output=True, timeout=90)
        return r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace")

    def test_command_cannot_swallow_the_next_request(self):
        inner = '\\"%s\\" -c \\"import sys; print(len(sys.stdin.read()))\\"' % sys.executable.replace("\\", "\\\\")
        out, err = self._run_with_piped_stdin('print(tools._run_shell("%s", {"timeout": 20})["text"])' % inner)
        self.assertIn("【输出】\n0", out.replace("\r\n", "\n"), err)
        self.assertIn("剩下的 下一轮请求", out, "那一行还得留给引擎自己读")

    def test_helpers_do_not_inherit_it_either(self):
        out, err = self._run_with_piped_stdin(
            "import subprocess\nc=[sys.executable,'-c','import sys;print(len(sys.stdin.read()))']\n"
            "print('a', procutil.run(c, capture_output=True, text=True).stdout.strip())\n"
            "print('b', procutil.run(c, capture_output=True, text=True, input='四个字呀').stdout.strip())\n"
            "print('c', procutil.popen(c, stdout=subprocess.PIPE, text=True).communicate()[0].strip())")
        self.assertIn("a 0", out, err)
        self.assertIn("b 4", out, "真要喂输入的照旧")
        self.assertIn("c 0", out)
        self.assertIn("剩下的 下一轮请求", out)

    def test_windows_call_is_unchanged(self):
        """Windows 上交给系统的写法不变：还是 shell=True、不指定外壳。"""
        seen = {}

        def fake(cmd, **kw):
            seen.update(kw, cmd=cmd)
            return mock.Mock(returncode=0)

        with mock.patch.object(tools, "_procutil_run", fake), mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp}):
            tools._run_shell("echo hi", {"cwd": "."})
        self.assertEqual(seen["cmd"], "echo hi")
        self.assertIs(seen["shell"], True)
        self.assertEqual(seen.get("executable"), None if WIN else platforminfo.shell_path())

    if not WIN:
        def _sh(self, cmd, **args):
            with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": os.path.join(self.tmp, "_ad")}):
                return tools._run_shell(cmd, dict({"cwd": "."}, **args))["text"]

        def test_bash_syntax_multiline_and_chinese(self):
            out = self._sh("[[ a == a ]] && echo 双括号\narr=(1 2 3)\necho 个数${#arr[@]}\nsource /dev/null && cat <(echo 进程替换)")
            for want in ("双括号", "个数3", "进程替换"):
                self.assertIn(want, out)

        def test_windows_path_gets_a_plain_explanation(self):
            self.assertIn("没有盘符", self._sh("cat 'C:\\Users\\a.txt'"))

        def test_interactive_prompt_fails_fast_instead_of_waiting(self):
            started = time.time()
            self._sh("read -r x < /dev/tty; echo 完", timeout=20)
            self.assertLess(time.time() - started, 10, "没有终端可读：当场报错，不能干等到超时")

        def test_minimal_path_is_completed_and_users_order_wins(self):
            home = os.path.join(self.tmp, "home")
            mine = os.path.join(home, ".local", "bin")
            os.makedirs(mine)
            tool = os.path.join(mine, "owl-fake-node")
            Path(tool).write_text("#!/bin/sh\necho 找到了\n", encoding="utf-8")
            os.chmod(tool, 0o755)
            with mock.patch.dict(os.environ, {"HOME": home, "PATH": "/usr/bin:/bin"}):
                merged = procutil.merged_path().split(os.pathsep)
                self.assertEqual(merged[:2], ["/usr/bin", "/bin"], "原来的顺序不动、排在最前")
                self.assertEqual(len(merged), len(set(merged)))
                self.assertTrue(all(os.path.isdir(d) for d in merged), "只补真有的目录")
                self.assertEqual(shutil.which("owl-fake-node", path=os.pathsep.join(merged)), tool)

        def test_locale_is_filled_only_when_it_cannot_print_chinese(self):
            clean = {k: v for k, v in os.environ.items() if k not in ("LANG", "LC_ALL", "LC_CTYPE")}
            for given, expect in (({}, True), ({"LANG": "C"}, True), ({"LANG": "zh_CN.UTF-8"}, False), ({"LC_ALL": "C"}, False)):
                with mock.patch.dict(os.environ, dict(clean, **given), clear=True):
                    procutil.prepare_process_env()
                    self.assertEqual("LC_CTYPE" in os.environ, expect, given)


if __name__ == "__main__":
    unittest.main()
