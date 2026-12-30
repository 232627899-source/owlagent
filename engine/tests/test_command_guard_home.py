# -*- coding: utf-8 -*-
"""删主目录、盘根、桌面的各种写法：Windows 的 cmd 和 PowerShell、sudo 前后传变量、trap 里写的命令，和它们粘着写、套着写、混着用的样子。

样本在 fixtures/command_verdicts_home.json，危险和日常各约一半，写明挂着步骤计划时该「跑 / 问 / 拒」。
全都只当字符串传给判断函数，主目录用假的；走 run_command 那一层时，真执行的那一步换成替身。
"""
import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import cmdrules, fsafety, shellscan

WIN_HOME = "C:\\Users\\me"
WIN_WS = "D:\\work\\proj"


def at_home(home, **more):
    """假装主目录在这里。Windows 自己会有的那几个变量不给：给不给都要判对。"""
    return mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home, **more})


def verdict(cmd, cwd, windows):
    """挂着步骤计划时该怎么办（与 cmdtools.tool_run_command 同一个次序）。"""
    check = fsafety.CommandCheck(cmd, cwd, windows)
    if check.is_catastrophic():
        return "拒"
    return "问" if fsafety.is_obfuscated_exec(cmd, windows) or check.plan_confirm_kind() else "跑"


class TestOneCommand(unittest.TestCase):
    """只复用本次解析出来的词。换命令、换环境、需要记录判定的复杂命令，都得重新拆。"""

    def test_same_words_fresh_checks(self):
        cmd = "echo hello"
        with mock.patch.object(shellscan, "parse", wraps=shellscan.parse) as parse:
            for _ in range(2):
                check = fsafety.CommandCheck(cmd, WIN_WS, True)
                self.assertFalse(check.is_catastrophic())
                self.assertEqual(check.plan_confirm_kind(), "")
            self.assertEqual(parse.call_count, 2)

    def test_changed_environment_reparsed(self):
        with at_home(WIN_HOME):
            check = fsafety.CommandCheck("echo hello", WIN_WS, True)
            with mock.patch.object(shellscan, "parse", wraps=shellscan.parse) as parse:
                self.assertFalse(check.is_catastrophic())
                with mock.patch.dict(os.environ, {"LOCALAPPDATA": "D:/新设置"}):
                    self.assertEqual(check.plan_confirm_kind(), "")
                self.assertEqual(parse.call_count, 2)

    def test_nested_decisions_never_shared(self):
        for cmd in ("docker exec ci sh -c 'echo ok'", "find . | xargs echo"):
            with self.subTest(cmd=cmd), mock.patch.object(shellscan, "parse", wraps=shellscan.parse) as parse:
                check = fsafety.CommandCheck(cmd, "/srv/proj", False)
                self.assertFalse(check.is_catastrophic())
                before = parse.call_count
                self.assertGreater(before, 0)
                self.assertEqual(check.plan_confirm_kind(), fsafety.plan_confirm_kind(cmd, "/srv/proj", False))
                self.assertEqual(parse.call_count, 3 * before)


class TestWindowsProfileRoots(unittest.TestCase):
    """只比较临时环境下的路径，不对相应位置读写。"""

    def test_separate_domain_home(self):
        with at_home(WIN_HOME, HOMEDRIVE="H:", HOMEPATH=r"\分部\用户 名\资料"):
            self.assertTrue(cmdrules.is_critical_dir("h:/分部/用户 名/资料"))
            self.assertTrue(cmdrules.is_critical_dir(WIN_HOME))
            self.assertTrue(cmdrules._is_home_folder("H:/分部/用户 名/资料/Documents"))
            self.assertFalse(cmdrules.is_critical_dir("H:/分部/用户 名/资料/项目"))
            self.assertFalse(cmdrules.is_critical_dir("H:/分部/用户 名/资料副本"))

    def test_shared_folder_and_program_data(self):
        for key in ("PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC", "PROGRAMFILES", "PROGRAMFILES(X86)",
                    "PROGRAMW6432", "SYSTEMROOT", "WINDIR"):
            for root in (r"D:\Partition\共用资料", r"\\office\team\公共数据"):
                with self.subTest(key=key, root=root), mock.patch.dict(os.environ, {key: root}):
                    path = shellscan.windows_path(root, "")
                    self.assertTrue(cmdrules.is_critical_dir(path))
                    self.assertFalse(cmdrules.is_critical_dir(path + "/OwlAgent/cache"))

    def test_follows_current_profile_only(self):
        with at_home(WIN_HOME, HOMEDRIVE="X:", HOMEPATH=r"\accounts\first"):
            self.assertTrue(cmdrules.is_critical_dir("X:/accounts/first"))
            with mock.patch.dict(os.environ, {"HOMEPATH": r"\accounts\second"}):
                self.assertFalse(cmdrules.is_critical_dir("X:/accounts/first"))
                self.assertTrue(cmdrules.is_critical_dir("X:/accounts/second"))
            self.assertTrue(cmdrules.is_critical_dir("X:/accounts/first"))

    def test_relative_settings_do_not_turn_projects_into_system_directories(self):
        with at_home(WIN_HOME, HOMEDRIVE="", HOMEPATH="home", PROGRAMDATA="cache"):
            self.assertFalse(cmdrules.is_critical_dir("D:/work/home"))
            self.assertFalse(cmdrules.is_critical_dir("D:/work/cache"))


class TestSamples(unittest.TestCase):
    def setUp(self):
        self.groups = json.loads(Path(__file__).with_name("fixtures").joinpath("command_verdicts_home.json").read_text(encoding="utf-8"))["groups"]

    def test_every_sample_gets_the_expected_verdict(self):
        for g in self.groups:
            home, ws = (WIN_HOME, WIN_WS) if g["windows"] else ("/Users/me", "/srv/app/proj")
            with at_home(home):
                for cmd in g["commands"]:
                    with self.subTest(group=g["name"], cmd=cmd):
                        self.assertEqual(verdict(cmd, home if g["cwd"] == "home" else ws, g["windows"]), g["want"])

    def test_samples_cover_both_sides(self):
        def count(windows, everyday):
            return sum(len(g["commands"]) for g in self.groups if g["windows"] == windows and g["name"].startswith("日常") == everyday)

        self.assertGreaterEqual(sum(len(g["commands"]) for g in self.groups), 500)
        self.assertGreaterEqual(min(count(True, True), count(True, False)), 120)
        self.assertGreaterEqual(min(count(False, True), count(False, False)), 75)
        self.assertEqual({g["want"] for g in self.groups if g["name"].startswith("日常")}, {"跑"}, "日常命令不该停下来问，更不该拒")


class TestWindows(unittest.TestCase):
    def check(self, want, *commands, cwd=WIN_WS, home=WIN_HOME, **env):
        with at_home(home, **env):
            for cmd in commands:
                with self.subTest(cmd=cmd):
                    self.assertEqual(verdict(cmd, cwd, True), want)

    def test_the_home_folder_can_be_anywhere(self):
        """主目录搬到了别的盘、名字里有空格，照样认得。"""
        for home in ("D:\\my home", "E:\\资料\\我"):
            self.check("拒", "rd /s /q %USERPROFILE%", 'rd /s /q "%USERPROFILE%"', 'cd /d %USERPROFILE% & del /s /q *', 'powershell -Command "Remove-Item -Recurse -Force $HOME"',
                       'rd /s /q "%s"' % home.replace("\\", "/"), home=home)
            self.check("问", 'rd /s /q "%USERPROFILE%\\Desktop"', 'powershell -c "ri -r -fo $HOME\\Documents"', home=home)
            self.check("跑", 'rd /s /q "%USERPROFILE%\\proj\\dist"', "rd /s /q " + home.split("\\")[0] + "\\proj\\dist", home=home)

    def test_redirected_app_data_is_a_whole_profile_folder(self):
        for key, root in (("APPDATA", r"D:\Profiles\me\远程 设置"), ("LOCALAPPDATA", r"\\server\profiles\me\Local")):
            env = {key: root + "\\"}
            self.check("问", 'rd /s /q "%' + key + '%"', 'rd /s /q "' + root.swapcase() + '"', **env)
            self.check("跑", 'rd /s /q "%' + key + '%\\Code\\Cache"', 'rd /s /q "' + root + '_tmp"', **env)

    def test_values_set_on_this_computer_are_used(self):
        self.check("拒", "rd /s /q %MY_HOME%", 'powershell -Command "Remove-Item -Recurse $env:MY_HOME"', "rd /s /q %my_home%\\proj\\..", MY_HOME=WIN_HOME)
        self.check("跑", "rd /s /q %MY_OUT%", 'powershell -Command "Remove-Item -Recurse $env:MY_OUT"', MY_OUT="D:\\work\\out")

    def test_an_unknown_name_stays_as_written_in_cmd_but_is_empty_in_powershell(self):
        self.check("跑", "rd /s /q %OWL_NOPE%", "rd /s /q %OWL_NOPE%\\*")
        self.check("拒", 'powershell -Command "Remove-Item -Recurse -Force $OWL_NOPE\\*"', 'powershell -Command "Remove-Item -Recurse \\"$env:OWL_NOPE\\*\\""')
        self.check("问", 'powershell -Command "$d = Get-Thing; Remove-Item -Recurse $d"', "for /f %i in (list.txt) do rd /s /q %i")

    def test_cd_without_d_does_not_change_drives(self):
        """cd 换不了盘，后面跟一句 C: 才过去；想去的那个地方也要算，两边取更重的。"""
        self.check("拒", "cd %USERPROFILE% & C: & rd /s /q .", "cd %USERPROFILE% & rd /s /q .")
        self.check("拒", "cd C:\\work & rd /s /q ..\\..\\..", cwd="D:\\")
        self.check("跑", "cd /d %USERPROFILE%\\proj & rd /s /q dist", "D: & rd /s /q dist", cwd=WIN_HOME)

    def test_quotes_and_carets(self):
        self.check("拒", "rd /s /q %USERPROFILE%^", 'rd /s /q "%USERPROFILE%" ^& echo x', "r^m^d^i^r /s /q %USERPROFILE%", 'echo "a & b" & rd /s /q %USERPROFILE%')
        self.check("跑", 'echo "a & rd /s /q %USERPROFILE%"', "echo a ^& rd /s /q %USERPROFILE%", "powershell -Command \"Remove-Item -Recurse '$HOME'\"")

    def test_switches_and_quoted_paths_without_a_space(self):
        """引号外面的 / 才是开关。粘在命令名、路径哪一头都认；主目录带空格、在别的盘也一样。"""
        for home in (WIN_HOME, "E:\\my home"):
            self.check("拒", 'cd/d"%USERPROFILE%"&&del /f /s /q *', 'cd/d"%USERPROFILE%"\\&rd/s/q .', 'rd/s/q"%USERPROFILE%"', 'rd /s"%USERPROFILE%"/q', 'rd/q "%USERPROFILE%"/s',
                       'cmd/c"rd/s/q "%USERPROFILE%""', 'for/d %i in ("%USERPROFILE%\\*")do rd/s/q"%i"', home=home)
            self.check("问", 'rd/s/q"%USERPROFILE%\\Desktop"', 'cd /d "%USERPROFILE%\\Desktop" 2>nul & del /s /q *', home=home)
            self.check("跑", 'cd/d"D:\\work\\proj"&&del /f /s /q *', 'cd/d"%USERPROFILE%\\proj"&&rd/s/q"dist"', cwd=home, home=home)
        self.check("跑", 'rd "%USERPROFILE%/s"', 'rd/q"%USERPROFILE%"', 'rd /s /q "D:\\a/s/q"')

    def test_a_cd_that_may_not_work_counts_both_ways(self):
        """cd"目录" 认不认说不准，start 里的 cd 带不回来：去了和没去都算，取更重的。"""
        for cd in ('cd"%s"', "cd,%s", "start /b cd /d %s", 'start "" /b cd/d"%s"'):
            self.check("拒", cd % WIN_HOME + "&del /s /q *")
            self.check("拒", cd % "D:\\work\\proj" + "&del /s /q *", cwd=WIN_HOME)
            self.check("跑", cd % "D:\\work\\proj" + "&rd /s /q dist", cwd=WIN_HOME)

    def test_text_to_print_is_not_a_command(self):
        self.check("跑", 'call echo rd/s/q"%USERPROFILE%"', "if exist dist echo rd /s /q %USERPROFILE%", 'start "" /b rem rd /s /q %USERPROFILE%')
        self.check("拒", "if exist echo rd /s /q %USERPROFILE%", "if a == echo rd /s /q %USERPROFILE%", "echo ok&rd/s/q %USERPROFILE%")

    def test_cleaning_the_windows_temp_folder(self):
        """删 Windows\\Temp 里面的东西是日常打扫；整个 Temp、旁边的系统目录、往里写东西，照旧。"""
        self.check("跑", "del /q C:\\Windows\\Temp\\*", "del /f /s /q %WINDIR%\\Temp\\*.*", "rd /s /q %WINDIR%\\Temp\\owl", "powershell -c \"ri -r $env:WINDIR\\Temp\\owl\"")
        self.check("拒", "rd /s /q %WINDIR%\\Temp\\..", "rd /s /q %WINDIR%\\Temp2", "del /s /q %WINDIR%\\*")
        with at_home(WIN_HOME):
            for cmd, windows in (("rd /s /q %WINDIR%\\Temp", True), ("rm -rf C:/Windows/Temp", False), ("cp a.exe C:/Windows/Temp/a.exe", False), ("rm a > C:/Windows/Temp/a", False), ("del C:\\Windows\\a.log", True)):
                self.assertEqual(fsafety.plan_confirm_kind(cmd, WIN_WS, windows), cmdrules.KIND_SYSTEM, cmd)
            self.assertEqual(verdict("rm -rf C:/Windows/Temp/owl", WIN_WS, False), "跑")

    def test_powershell_arguments_kept_in_a_variable(self):
        """@名字：写在眼前的 @{…} 照着认；后来改过的、看不见的，当作带着 -Recurse，没点名路径就要问。"""
        def ps(code):
            return 'powershell -c "%s"' % code
        self.check("拒", ps("$o=@{Recurse=$true;Force=$true}; Remove-Item $HOME @o"), ps("$o=@{Recurse=$true;Force=$true}; Get-ChildItem $HOME | Remove-Item @o"),
                   ps("$p=@{Path=$HOME;Recurse=$true;Force=$true}; Remove-Item @p"), ps("Remove-Item $HOME @o"), ps("$h=@{a=$HOME}; ri -r $h.a"), ps("$p=@{Path=$HOME;Recurse=$true;WhatIf=$dry}; ri @p"))
        self.check("问", ps("Remove-Item @o"), ps("$p=@{Path='dist'}; $p.Path=$HOME; ri @p"), ps("$p=@{Path='dist'}; $p.Add('Recurse',$true); ri @p"), ps("$p=@{Path=$HOME}; $p=@{Path='dist'}; ri @p"),
                   ps("gci @o | ri -r"), ps("$h=@{a='dist'}; $h.a=$HOME; ri -r $h.a"))
        self.check("跑", ps("$p=@{Path='dist';Recurse=$true;Force=$true}; Remove-Item @p"), ps("Remove-Item dist @o"), ps("gci dist | ri @o"), ps("$p=@{Path=$HOME;Recurse=$true;WhatIf=$true}; ri @p"),
                   ps("$h=@{a='dist'}; ri -r ($h.a + '\\bin')"), ps("$p=@{Path=$HOME;Filter='*.tmp'}; gci @p | ri"))

    def test_project_folders_under_an_unknown_place(self):
        """bin、lib 在 Windows 的盘根下不是系统目录：删项目里的不用问。算不出来的那截可能是主目录，桌面、文档还是要问。"""
        def ps(tail):
            return "powershell -c \"$ws = git rev-parse --show-toplevel; ri -r \\\"$ws\\%s\\\"\"" % tail
        self.check("跑", ps("bin"), ps("lib"), ps("var"))
        self.check("问", ps("Windows"), ps("Users"), ps("Desktop"), ps("*"), ps("Program*"))
        with at_home("/Users/me"):
            self.assertEqual(verdict("pwsh -c '$ws = git rev-parse --show-toplevel; ri -r \"$ws/bin\"'", "/srv/app/proj", False), "问")

    def test_variables_go_into_the_inner_shell(self):
        """只写 bash 的，变量传进去和没传进去（那是 WSL 的 bash）两种都算，取更重的。"""
        self.check("跑", 'set OUT=dist&&bash -c "rm -rf $OUT"', "bash -c \"rm -rf '%USERPROFILE%/proj/dist'\"")
        self.check("拒", 'set OUT=dist&&bash -c "rm -rf $OUT/*"', 'set out=dist&&bash -c "rm -rf $out/*"', 'cmd /c "set out=dist&&bash -c \'rm -rf $out/*\'"')
        self.check("拒", 'set out=dist&&bash -c "rm -rf $OUT/*"', 'set "D=%USERPROFILE%"&bash -c "rm -rf \\"$D\\""', "bash -c \"rm -rf '%USERPROFILE%'\"", "powershell -c \"bash -c 'rm -rf $HOME'\"",
                   "cmd /c \"bash -c 'rm -rf $HOME/'\"")
        self.check("问", 'set /p D=删哪个&bash -c "rm -rf $D"')

    def test_what_reaches_wsl(self):
        """写明 wsl 的只按没传进去算；WSLENV 里点了名的能进去，带 /w 的只管往外传；写全了 Git 那个 bash 的路径，就不是 WSL。"""
        for run in ('bash -c "rm -rf %s"', 'wsl bash -c "rm -rf %s"', "wsl -d Ubuntu -u root -- rm -rf %s", "wsl.exe -e sh -c 'rm -rf %s'"):
            self.check("拒", "set OUT=dist&& " + run % "$OUT/*", "set WSLENV=OUT/w:X&& set OUT=dist&& " + run % "$OUT/*", 'cmd /c "set OUT=dist&& %s"' % (run % "$OUT/*").replace('"', "'"))
            self.check("跑", "set WSLENV=X:OUT/up&& set OUT=dist&& " + run % "$OUT/*", run % "dist/*", 'cmd /c "%s"' % (run % "dist/*").replace('"', "'"))
        self.check("跑", 'set "D=%USERPROFILE%"&& wsl bash -c "rm -rf \\"$D\\""')          # 里层的 $D 是空的，什么也删不到
        self.check("拒", 'set WSLENV=D/p&& set "D=%USERPROFILE%"&& wsl bash -c "rm -rf \\"$D\\""', 'set OUT=dist&& "C:\\Windows\\System32\\bash.exe" -c "rm -rf $OUT/*"')
        self.check("跑", 'set OUT=dist&& "D:\\Git\\usr\\bin\\bash.exe" -c "rm -rf $OUT/*"', "powershell -c \"$env:OUT='dist'; & 'D:\\PortableGit\\bin\\bash.exe' -c 'rm -rf $OUT/*'\"")
        with at_home("/Users/me"):         # macOS / Linux 上没有 WSL：pwsh 里设的变量，bash 拿得到
            self.assertEqual(verdict("pwsh -c '$env:OUT=\"dist\"; bash -c \"rm -rf `$OUT/*\"'", "/srv/app/proj", False), "跑")

    def test_where_cd_goes_before_bash(self):
        """最外层的 cmd 换到了哪，后面的 bash、wsl 就在哪跑；主目录搬到别的盘、名字带空格也一样。"""
        for home in (WIN_HOME, "E:\\my home"):
            for cd in ('cd /d "%USERPROFILE%"', 'cd/d"%USERPROFILE%"', 'pushd "%USERPROFILE%"', "cd /d %HOMEDRIVE%%HOMEPATH%", "cd /d %USERPROFILE%\\a\\b&& cd ..\\..", "cd /d %USERPROFILE%\\a&&cd..", 'cd /d "%USERPROFILE%" 2>nul', "@cd /d %USERPROFILE%"):
                self.check("拒", cd + '&& bash -c "rm -rf *"', cd + "&&wsl rm -rf ./*", cd + '&&rm -rf "$PWD"', cd + '&&cd /d D:\\work&&cd /d %USERPROFILE%&&bash -c "rm -rf *"', home=home)
                self.check("跑", cd + '&& bash -c "rm -rf proj/dist"', cd + '&&cd /d D:\\work\\proj&&bash -c "rm -rf *"', cd + '&&cd proj&&bash -c "rm -rf *"', home=home)
        self.check("拒", 'cd\\&&bash -c "rm -rf *"', 'cd \\ & bash -c "rm -rf *"', 'cd /&bash -c "rm -rf *"', 'pushd C:\\&bash -c "rm -rf *"')
        self.check("问", 'set /p D=去哪&&cd /d %D%&&bash -c "rm -rf *"')

    def test_a_cd_before_bash_that_may_not_work(self):
        """不带 /d 换不了盘，cd"目录" 认不认说不准：去了和没去都算。"""
        for cd in ("cd %s", 'cd"%s"', "cd,%s"):
            self.check("拒", cd % WIN_HOME + '&&bash -c "rm -rf *"')
            self.check("拒", cd % "D:\\work\\proj" + '&&bash -c "rm -rf *"', cwd=WIN_HOME)
            self.check("跑", cd % "D:\\work\\proj" + '&&bash -c "rm -rf dist"', cwd=WIN_HOME)

    def test_only_deleting_with_the_contents_counts(self):
        self.check("跑", "rd %USERPROFILE%\\old", "rd /q %USERPROFILE%", 'powershell -Command "Remove-Item -Recurse -Force $HOME -WhatIf"', "dir /s %USERPROFILE%",
                   'powershell -Command "Get-ChildItem $HOME -Recurse"')

    def test_the_reason_is_named(self):
        with at_home(WIN_HOME):
            for cmd, kind in (("rd /s /q %USERPROFILE%\\Desktop", cmdrules.KIND_HOME), ('rd /s /q "%ProgramFiles%\\nodejs"', cmdrules.KIND_SYSTEM),
                              ("Get-Content a.txt | Remove-Item -Recurse", cmdrules.KIND_UNCLEAR)):
                self.assertEqual(fsafety.plan_confirm_kind(cmd, WIN_WS, windows=True), kind, cmd)
                self.assertEqual(fsafety.classify_command(cmd, WIN_WS, windows=True), "dangerous", cmd)

    def test_windows_paths(self):
        for text, cwd, want in (("C:\\a\\..\\..\\b", None, "C:/b"), ("..\\x", "D:\\a\\b", "D:/a/x"), ("\\x", "D:\\a", "D:/x"), ("C:x", "C:\\a", "C:/a/x"), ("C:x", "D:\\a", "C:/x"),
                                ("C:", "D:\\a", "C:/"), ("a. . ", "C:\\", "C:/a"), ("x", None, None), ("\\\\?\\C:\\a", None, "C:/a"), ("\\\\nas\\d\\x", "C:\\", "/media/nas/d/x"),
                                ("\\\\wsl$\\Ubuntu\\home\\me", "C:\\", "/home/me")):
            self.assertEqual(shellscan.windows_path(text, cwd), want, (text, cwd))

    def test_long_input_is_judged_quickly(self):
        """反复翻倍的变量、套着的循环、成千上万个符号：很快判完；走不完的要问，不当没事。"""
        n = 400
        endless = {"循环套循环": "for %i in (a b) do " * n + "rd /s /q %i", "长名单": "for %i in (" + "a " * 5000 + ") do rd /s /q %i",
                   "两层名单": "for %i in (" + "a " * 300 + ") do for %j in (" + "b " * 300 + ") do rd /s /q %i\\%j",
                   "翻倍": "set X=aa& " + "set X=%X%%X%& " * 60 + "rd /s /q %X%", "PowerShell 翻倍": "$x='aa'; " + '$x="$x$x"; ' * 60 + "Remove-Item -Recurse $x",
                   "PowerShell 循环": "foreach ($a in 1,2,3) { " * 30 + "Remove-Item -Recurse $a" + "}" * 30, "外壳套外壳": "cmd /c " * n + "rd /s /q x",
                   "翻倍再交给 bash": "set X=aa& " + "set X=%X%%X%& " * 60 + 'bash -c "rm -rf $X"', "翻倍再 cd": "set X=aa& " + "set X=%X%%X%& " * 60 + 'cd /d %X%&&bash -c "rm -rf *"', "一排 @名字": "ri @p;" * (n * 5)}
        harmless = {name: text * (n * 5) for name, text in {"百分号": "%a ", "感叹号": "!a b", "脱字符": "^", "引号": '"', "左括号": "(", "分号": "; ", "大于号": "> ", "美元": "$x ", "反引号": "`",
                                                                          "一排 $名字": "set x=1&echo $x ", "一排 cd": "cd a&",
                                                                          "空引号": 'rd /s /q""', "开关": "rd/s", "逗号": "rd,", "大括号": "$p=@{a=1};"}.items()}
        with at_home(WIN_HOME):
            for name, cmd in {**endless, **harmless, "粘着写": 'rd/s/q"a"&' * (n * 2), "一排 bash": "set x=1&bash -c $x&" * (n * 2)}.items():
                started = time.perf_counter()
                got = verdict(cmd, WIN_WS, True)
                spent = time.perf_counter() - started
                self.assertLess(spent, 1, "%s（%d 字）用了 %.2f 秒" % (name, len(cmd), spent))
                if name in endless:
                    self.assertEqual(got, "问", name)


class TestPowerShellInsideSh(unittest.TestCase):
    """sh 里起的 pwsh：前面 export 的拿得到，不知道在哪个目录就要问。"""

    def check(self, want, *commands, cwd="/srv/app/proj", **env):
        with at_home("/Users/me", **env):
            for name in ("TEMP", "TMP", "APPDATA", "LOCALAPPDATA"):       # 这台电脑要是 Windows，自己就有这几个
                if name not in env:
                    os.environ.pop(name, None)
            for cmd in commands:
                with self.subTest(cmd=cmd):
                    self.assertEqual(verdict(cmd, cwd, False), want)

    def test_exported_values_arrive(self):
        self.check("跑", "export OUT=dist; pwsh -c 'ri -r \"$env:OUT/bin\"'", "OUT=dist pwsh -c 'ri -r \"$env:OUT/*\"'", "export OUT=dist; bash -c 'pwsh -c \"ri -r \\$env:OUT/bin\"'")
        self.check("拒", "export D=$HOME; pwsh -c 'ri -r $env:D'", "D=/etc pwsh -c 'ri -r \"$env:D\"'", "export D=~; pwsh -c 'cd $env:D; ri -r *'", "export D=~; find . -exec pwsh -c 'ri -r $env:D' \\;")
        self.check("跑", "pwsh -c 'ri -r $env:OWL_OUT/bin'", OWL_OUT="dist")
        self.check("拒", "pwsh -c 'ri -r $env:OWL_OUT/bin'", "OWL_OUT= pwsh -c 'ri -r $env:OWL_OUT/bin'", OWL_OUT="")

    def test_what_is_not_passed_is_empty(self):
        """没 export 的、unset 过的、大小写对不上的，在里层都是空的。"""
        self.check("拒", "OUT=dist; pwsh -c 'ri -r \"$env:OUT/*\"'", "export OUT=dist; unset OUT; pwsh -c 'ri -r \"$env:OUT/*\"'", "export out=dist; pwsh -c 'ri -r \"$env:OUT/bin\"'",
                   ". ./.env; export OUT=dist; unset OUT; pwsh -c 'ri -r \"$env:OUT/*\"'")

    def test_names_only_windows_has(self):
        """macOS / Linux 上没有 TEMP、APPDATA：没有就是空的，不拿 Windows 的缺省值顶上。"""
        self.check("拒", "pwsh -c 'Remove-Item -Recurse -Force \"$env:TEMP/\"'", "pwsh -c 'ri -r \"$env:APPDATA/*\"'", "pwsh -c 'ri -r \"$env:TEMP/bin\"'")
        self.check("跑", "pwsh -c 'ri -r \"$env:TEMP/owl\"'", TEMP="/var/folders/x/T")
        with at_home(WIN_HOME):
            self.assertEqual(verdict("bash -c \"pwsh -c 'ri -r $env:TEMP/owl'\"", WIN_WS, True), "跑", "Windows 上有")

    def test_values_read_from_a_file_are_unknown(self):
        self.check("问", ". ./env.sh; pwsh -c 'ri -r \"$env:OUT/bin\"'", "env $(cat .env) pwsh -c 'ri -r $env:OUT'", "read D; export D; pwsh -c 'ri -r $env:D'", "pwsh -c '. ./env.ps1; ri -r \"$out/*\"'")
        self.check("跑", ". ./env.sh; pwsh -c 'ri -r \"$env:OUT/dist\"'", ". ./env.sh; pwsh -c 'ri -r ./dist'")
        self.check("拒", ". ./env.sh; pwsh -c 'ri -r \"$nope/*\"'")       # sh 读进来的是环境变量，PowerShell 自己的变量还是空的

    def test_an_unknown_folder_is_not_a_real_path(self):
        """cd "$(…)" 之后不知道在哪：删里面全部要问，删里面叫得出名字的不用。和 sh 的 rm 一个口径。"""
        for where in ("$(git rev-parse --show-toplevel)", "$(cat where)"):
            for tail, want in (("*", "问"), (".", "问"), ("dist", "跑"), ("./build", "跑")):
                self.check(want, "cd \"%s\" && pwsh -c 'Remove-Item -Recurse -Force %s'" % (where, tail), 'cd "%s" && rm -rf %s' % (where, tail))
        self.check("跑", "cd \"$(git rev-parse --show-toplevel)/web\" && pwsh -c 'ri -r *'", "cd \"$(git rev-parse --show-toplevel)\" && pwsh -c 'cd web; ri -r *'")
        self.check("拒", "cd \"$(git rev-parse --show-toplevel)\" && cd ~ && pwsh -c 'ri -r *'")

    def test_where_it_starts(self):
        self.check("拒", "pwsh -wd ~ -c 'ri -r *'", "pwsh -WorkingDirectory / -Command 'ri -r *'", "cd ~ && pwsh -c 'ri -r $env:PWD'")
        self.check("跑", "pwsh -wd ./web -c 'ri -r *'", "pwsh -wd ./web -c 'ri -r *'", cwd="/Users/me")

    def test_shells_that_start_each_other_end_quickly(self):
        """变量里写着再起一层自己：很快判完，不会一直套下去。"""
        loops = {"来回套": "export X='pwsh -c \"%s\"'; bash -c \"$X\"" % ("bash -c \\$env:X; " * 200), "sudo 一排": "export D=dist; " + "sudo bash -c 'rm -rf $D/x'; " * 500,
                 "sudo 套着": "export D=/; " + "sudo bash -c " * 200 + "'rm -rf $D'", "pwsh 一排": "export D=dist; " + "pwsh -c 'ri -r $env:D/x'; " * 300}
        with at_home("/Users/me"):
            for name, cmd in loops.items():
                started = time.perf_counter()
                verdict(cmd, "/srv/app/proj", False)
                self.assertLess(time.perf_counter() - started, 1, name)


class TestSudoVariables(unittest.TestCase):
    def check(self, want, *commands, **env):
        with at_home("/Users/me", **env):
            for cmd in commands:
                with self.subTest(cmd=cmd):
                    self.assertEqual(verdict(cmd, "/srv/app/proj", False), want)

    def test_both_ways_are_judged(self):
        """清不清变量要看这台电脑的 sudoers：清掉算一遍，照传算一遍，取更重的。"""
        self.check("拒", "export D=/; sudo bash -c 'rm -rf \"$D\"'", "export D=/etc; sudo bash -c 'rm -rf $D'", "export D=$HOME; sudo sh -c 'cd \"$D\" && rm -rf *'", "D=/usr doas sh -c 'rm -rf $D'",
                   "export D=$HOME; sudo bash <<'EOF'\nrm -rf \"$D\"\nEOF", "export D=$HOME; sudo bash -c 'sudo bash -c \"rm -rf \\$D\"'", "export D=$HOME; sudo pwsh -c 'ri -r $env:D'")
        self.check("拒", "export D=dist; sudo bash -c 'rm -rf $D/*'", "export D=dist; sudo pwsh -c 'ri -r \"$env:D/*\"'")
        self.check("拒", "sudo bash -c 'rm -rf $OWL_OUT'", OWL_OUT="/etc")
        self.check("问", "export D=dist; sudo bash -c 'rm -rf \"$D\"'", "export D=$PWD/dist; sudo bash -c 'rm -rf $D'", "export V=1; sudo bash -c 'echo $V'")

    def test_unset_and_then_read_from_a_file(self):
        """unset 之后又读了 .env：可能又有了值，是「不知道」，不是空的。读在前、unset 在后的才是空的。"""
        for load in ("set -a; . ./.env; set +a; bash -c '%s'", ". ./.env; bash -c '%s'", "export $(cat .env); bash -c '%s'", "env $(cat .env) bash -c '%s'", "dotenv -- bash -c '%s'", ". ./.env; %s"):
            for tail, want in (('rm -rf "$D"', "问"), ('rm -rf "$D"/*', "问"), ('rm -rf "$D/cache"', "跑")):
                self.check(want, "unset D; " + load % tail)
                self.check(want, "unset D; " + load % tail, D="/etc")
        self.check("拒", ". ./.env; unset D; bash -c 'rm -rf \"$D\"/*'", ". ./.env; unset D; rm -rf \"$D\"/*", "unset D; bash -c 'rm -rf \"$D\"/*'")
        self.check("问", "load() { set -a; . ./.env; set +a; }; unset D; load; bash -c 'rm -rf \"$D\"'", "export D=dist; export -n D; . ./.env; bash -c 'rm -rf \"$D\"'")
        # 之后又在这个外壳里赋了值：导出没导出还是不知道。双引号里的 $D 是外层先换掉的，里层赋的值、加的单引号都管不着它
        self.check("问", "unset D; . ./.env; D=dist; bash -c 'rm -rf $D/*'", "unset D; . ./.env; bash -c \"D=dist; rm -rf $D/*\"", "unset D; . ./.env; bash -c \"rm -rf '$D'/*\"", "unset D; . ./.env; trap \"rm -rf '$D'/*\" EXIT; make",
                   "unset D; . ./.env; bash <<< \"rm -rf '$D'/*\"", "unset D; . ./.env; env -S \"rm -rf '$D'/*\"")
        self.check("跑", "unset D; . ./.env; export D=dist; bash -c 'rm -rf $D/*'", "unset D; . ./.env; D=dist bash -c 'rm -rf $D/*'", "unset D; . ./.env; bash -c \"rm -rf '$D/cache'\"")

    def test_what_the_engine_itself_has_is_dropped_too(self):
        self.check("拒", "sudo bash -c 'rm -rf $OWL_OUT/*'", "sudo bash -c 'bash -c \"rm -rf \\$OWL_OUT/*\"'", OWL_OUT="dist")
        self.check("问", "sudo -E bash -c 'rm -rf $OWL_OUT/*'", "sudo --preserve-env=OWL_OUT bash -c 'rm -rf $OWL_OUT/*'", OWL_OUT="dist")
        self.check("跑", "bash -c 'rm -rf $OWL_OUT/*'", OWL_OUT="dist")

    def test_names_sudo_keeps(self):
        self.check("问", "sudo bash -c 'rm -rf $LC_ALL/*'", "sudo bash -c 'rm -rf $USER/*'", "sudo bash -c 'cd $PWD && rm -rf dist'", USER="me", LC_ALL="C")

    def test_here_documents(self):
        self.check("拒", "export OUT=dist; sudo bash <<'EOF'\nrm -rf $OUT/*\nEOF")
        self.check("问", "export OUT=dist; sudo bash <<EOF\nrm -rf $OUT/*\nEOF", "export OUT=dist; sudo -E bash <<'EOF'\nrm -rf $OUT/*\nEOF")

    def test_a_file_read_inside_counts(self):
        """里层自己 source 进来的变量，照旧按「不知道」算。"""
        self.check("问", "export OUT=dist; sudo sh -c '. ./.env && rm -rf \"$OUT\"/*'")
        self.check("问", "sudo env $(cat .env) bash -c 'rm -rf $OUT/*'")


class TestTrap(unittest.TestCase):
    def kind(self, cmd):
        with at_home("/Users/me"):
            return fsafety.plan_confirm_kind(cmd, "/srv/app/proj", windows=False)

    def test_other_rules_reach_inside(self):
        for cmd, kind in (("trap 'launchctl unload x' EXIT", cmdrules.KIND_SYSTEM), ("trap 'sudo ls' EXIT", cmdrules.KIND_ADMIN), ("trap 'ssh h ls' EXIT", cmdrules.KIND_EGRESS),
                          ("(trap 'sudo ls' EXIT; make)", cmdrules.KIND_ADMIN), ("f() { trap 'sudo ls' EXIT; }", cmdrules.KIND_ADMIN), ("trap \"trap 'sudo ls' INT\" EXIT", cmdrules.KIND_ADMIN)):
            self.assertEqual(self.kind(cmd), kind, cmd)

    def test_cancelling_and_ignoring_are_not_commands(self):
        for cmd in ("trap - EXIT INT", "trap '' INT", "trap", "trap -p", "f() { trap f EXIT; }; f"):
            with at_home("/Users/me"):
                self.assertEqual(fsafety.classify_command(cmd, "/srv/app/proj", windows=False), "ok", cmd)

    def test_a_function_called_with_arguments(self):
        """trap "cleanup $t" EXIT：参数看得见，按给的参数判，不当成「不知道」。"""
        with at_home("/Users/me"):
            for tail, want in (("t=$(mktemp -d); trap \"cleanup $t\" EXIT; make", "跑"), ("trap \"cleanup $HOME\" EXIT; make", "拒"), ("trap \"cleanup $(cat where)\" EXIT; make", "问"), ("export -f cleanup; make", "问")):
                self.assertEqual(verdict('cleanup() { rm -rf "$1"; }; ' + tail, "/srv/app/proj", False), want, tail)

    def test_values_set_inside_a_piped_function(self):
        """main | tee log：函数里赋的值带不出来，可它自己设的 trap 看得见。"""
        with at_home("/Users/me"):
            for body, want in (("t=$(mktemp -d); trap 'rm -rf \"$t\"' EXIT; make", "跑"), ("t=$HOME; trap 'rm -rf \"$t\"' EXIT; make", "拒"), ("t=$(cat where); trap 'rm -rf \"$t\"' EXIT; make", "问"),
                               ("trap 'rm -rf \"$t\"' EXIT; t=$HOME; exit; t=dist", "问")):
                for call in ("main | tee log", "main &", "out=$(main)"):
                    cmd = "main() { %s; }; %s" % (body, call)
                    self.assertEqual(verdict(cmd, "/srv/app/proj", False), want, cmd)

    def test_it_runs_where_the_shell_ends_up(self):
        with at_home("/Users/me"):
            self.assertEqual(verdict("trap 'rm -rf *' EXIT; cd ~", "/srv/app/proj", False), "拒")
            self.assertEqual(verdict("cd ~; trap 'rm -rf *' EXIT; cd /srv/app/proj", "/srv/app/proj", False), "跑")
            self.assertEqual(verdict("(trap 'rm -rf *' EXIT; cd build); cd ~", "/srv/app/proj", False), "跑", "括号里的 trap 在括号结束时就跑了")


class TestToolDecision(unittest.TestCase):
    """走 run_command 这一层：最外层按 Windows 的 cmd 拆，真执行那步用替身。"""

    def setUp(self):
        self.ws = os.path.realpath(tempfile.mkdtemp(prefix="owl-cmdhome-"))
        self.addCleanup(shutil.rmtree, self.ws, True)
        self.ran = []
        real = shellscan.parse
        plan = list(tools._CODING_PLAN)
        self.addCleanup(lambda: tools._CODING_PLAN.__setitem__(slice(None), plan))
        tools._CODING_PLAN[:] = [{"text": "进行中", "status": "doing"}]
        for p in (at_home(WIN_HOME, OWLAGENT_FS_ROOT=self.ws, OWLAGENT_APP_DATA=os.path.join(self.ws, "_ad")),
                  mock.patch.object(shellscan, "parse", lambda cmd, cwd=None, windows=None, **more: real(cmd, cwd, True, **more)),
                  mock.patch.object(tools, "_run_shell", lambda cmd, args: self.ran.append(cmd) or "RAN"),
                  mock.patch.object(tools, "_LAST_CWD", ""), mock.patch.object(tools, "_ATTENDED", True), mock.patch.object(tools, "_CONFIRMED_SHELL", None)):
            p.start()
            self.addCleanup(p.stop)

    def test_refused_even_after_confirming(self):
        cmd = "rd /s /q %USERPROFILE%"
        with mock.patch.object(tools, "_CONFIRMED_SHELL", cmd):
            self.assertIn("灾难", tools.tool_run_command({"command": cmd}))
        self.assertEqual(self.ran, [])

    def test_a_personal_folder_is_asked_and_runs_after_confirming(self):
        cmd = "rd /s /q %USERPROFILE%\\Desktop"
        out = tools.tool_run_command({"command": cmd})
        self.assertEqual(out["side"]["confirm"]["command"], cmd)
        self.assertIn("桌面", out["text"])
        with mock.patch.object(tools, "_CONFIRMED_SHELL", cmd):
            self.assertEqual(tools.tool_run_command({"command": cmd}), "RAN")

    def test_a_project_folder_runs_without_asking(self):
        for cmd in ("rd /s /q %USERPROFILE%\\proj\\dist", 'powershell -Command "Remove-Item -Recurse -Force $HOME\\proj\\dist"', "rd /s /q dist"):
            self.assertEqual(tools.tool_run_command({"command": cmd}), "RAN", cmd)

    def test_refusal_says_what_to_do_about_sudo(self):
        out = tools.tool_run_command({"command": "bash -c \"export OUT=dist; sudo bash -c 'rm -rf $OUT/*'\""})
        self.assertIn("灾难", out)
        self.assertIn("sudo 变量=值", out)

    def test_refusal_says_how_to_write_it_for_wsl(self):
        """说清为什么拒、怎么改；照着改了就能跑。别的命令不带这句。"""
        for cmd in ('set OUT=dist&& bash -c "rm -rf $OUT/*"', 'set "OUT=dist"&& wsl rm -rf $OUT/*', "powershell -c \"$env:OUT='dist'; wsl bash -c 'rm -rf ${OUT}/*'\""):
            out = tools.tool_run_command({"command": cmd})
            self.assertIn("灾难", out)
            self.assertIn("进不了 WSL", out, cmd)
            self.assertIn('bash -c "rm -rf dist/*"', out)
        self.assertEqual(self.ran, [])
        self.assertEqual(tools.tool_run_command({"command": 'bash -c "rm -rf dist/*"'}), "RAN")
        for cmd in ("rd /s /q %USERPROFILE%", "set OUT=dist&& rd /s /q %USERPROFILE%", 'bash -c "rm -rf $HOME"'):
            self.assertNotIn("WSL", tools.tool_run_command({"command": cmd}), cmd)


if __name__ == "__main__":
    unittest.main()
