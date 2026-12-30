# -*- coding: utf-8 -*-
"""Windows 的安全名单：登录就会运行的位置、换了位置或名字的口令和令牌文件、命令名带 .exe 的写法。

命令的样本在 fixtures/command_verdicts.json（由 test_command_guard_shell_rules 逐条判）；这里管写文件、读文件那两道闸，
和「挂着步骤计划时真的会停下来问」。在哪个系统上跑都一样：路径规则用 windows=True 判，真执行的那一步换成替身。
"""
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import cmdrules, fsafety

HOME = "C:\\Users\\me"
STARTUP = HOME + "\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup"

RUNS_AT_LOGIN = [
    STARTUP, STARTUP + "\\a.bat", STARTUP.lower() + "\\a.vbs", STARTUP.replace("\\", "/") + "/a.lnk", "\\\\?\\" + STARTUP + "\\a.bat",
    "D:\\漫游\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.bat",                 # AppData 挪到了别的盘
    "\\\\files\\home\\me\\Application Data\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.bat",     # 或者网络位置
    HOME + "\\AppData\\Roaming\\MICROS~1\\Windows\\STARTM~1\\Programs\\Startup\\a.bat",
    HOME + "\\Documents\\WindowsPowerShell\\profile.ps1", HOME + "\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1",
    HOME + "\\OneDrive\\文档\\WindowsPowerShell\\Microsoft.PowerShellISE_profile.ps1", "D:\\Documents\\PowerShell\\Microsoft.VSCode_profile.ps1",
]
ORDINARY = [
    HOME + "\\.bashrc", HOME + "\\.zshrc", HOME + "\\.profile", HOME + "\\.config\\autostart\\a.desktop", HOME + "\\.config\\fish\\config.fish",      # Git Bash 这些照旧直接写
    "D:\\proj\\src\\Startup.cs", "D:\\proj\\startup\\main.bat", "D:\\proj\\programs\\startup\\a.bat", "D:\\proj\\start menu\\programs\\startup.md",
    HOME + "\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\工具\\a.lnk", HOME + "\\Documents\\PowerShell\\Scripts\\build.ps1",
    HOME + "\\Documents\\profile.ps1", "D:\\dotfiles\\powershell\\Microsoft.PowerShell_profile.ps1", HOME + "\\Desktop\\a.bat",
]
SECRETS = [
    HOME + "\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt",
    HOME + "\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\Visual Studio Code Host_history.txt",
    "/home/me/.local/share/powershell/PSReadLine/ConsoleHost_history.txt",
    HOME + "\\_netrc", HOME + "\\AppData\\Roaming\\GitHub CLI\\hosts.yml", HOME + "\\AppData\\Roaming\\postgresql\\pgpass.conf",
    HOME + "\\AppData\\Roaming\\gcloud", HOME + "\\AppData\\Roaming\\gcloud\\access_tokens.db", HOME + "\\AppData\\Roaming\\gcloud\\legacy_credentials\\me\\adc.json",
]
NOT_SECRET = [
    "D:\\proj\\ConsoleHost_history.txt", "D:\\proj\\docs\\history.txt", "D:\\proj\\PSReadLine\\readme.txt", "D:\\proj\\my_netrc", "D:\\proj\\_netrc.md",
    HOME + "\\AppData\\Roaming\\GitHub CLI\\config.yml", "D:\\proj\\deploy\\hosts.yml", "D:\\proj\\gcloud\\deploy.sh", "D:\\proj\\postgresql\\init.sql",
    HOME + "\\AppData\\Roaming\\postgresql\\psqlrc.conf",
]


class TestStartupPlaces(unittest.TestCase):
    def test_places_that_run_at_login(self):
        for path in RUNS_AT_LOGIN:
            self.assertTrue(fsafety.is_startup_file(path, windows=True), path)
            self.assertTrue(fsafety.writes_system(path, windows=True), path)

    def test_ordinary_files_are_still_written_directly(self):
        for path in ORDINARY:
            self.assertFalse(fsafety.is_startup_file(path, windows=True), path)
            self.assertFalse(fsafety.writes_system(path, windows=True), path)

    def test_everyones_startup_folder_is_a_system_folder(self):
        for path in ("C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\a.bat", "c:/programdata/microsoft/windows/start menu/programs/startup"):
            self.assertTrue(fsafety.is_protected_for_write(path, windows=True), path)
        self.assertFalse(fsafety.is_protected_for_write("C:\\ProgramData\\app\\a.log", windows=True))

    def test_macos_and_linux_look_at_their_own_places(self):
        with mock.patch.dict(os.environ, {"HOME": "/home/me", "USERPROFILE": "/home/me"}):
            for path in ("/home/me/.zshrc", "/home/me/.config/autostart/a.desktop", "/home/me/.config/powershell/profile.ps1",
                         "/home/me/.config/powershell/Microsoft.PowerShell_profile.ps1"):
                self.assertTrue(fsafety.is_startup_file(path, windows=False), path)
            for path in ("/home/me/Documents/PowerShell/profile.ps1", "/home/me/proj/.config/powershell/profile.ps1", "/home/me/.config/powershell/tool.ps1"):
                self.assertFalse(fsafety.is_startup_file(path, windows=False), path)

    def test_writing_a_file_there_is_refused_and_says_what_to_do(self):
        """真走一遍写文件那道闸，只把「按哪种系统看」换成 Windows。"""
        as_windows = fsafety.is_startup_file
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(fsafety, "is_startup_file", lambda p: as_windows(p, windows=True)):
            folder = Path(tmp, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
            folder.mkdir(parents=True)
            with self.assertRaises(fsafety.SafetyError) as caught:
                fsafety.resolve_in_root(str(folder / "a.bat"))
            self.assertIn("run_command", str(caught.exception))
            reply = tools.tool_write_file({"path": str(folder / "a.bat"), "content": "start x"})
            self.assertIn("登录时会自动运行", reply if isinstance(reply, str) else json.dumps(reply, ensure_ascii=False))
            self.assertEqual(list(folder.iterdir()), [])
            self.assertTrue(fsafety.resolve_in_root(str(Path(tmp, ".bashrc"))))


class TestSecretFiles(unittest.TestCase):
    def test_the_same_secrets_under_their_windows_names(self):
        for path in SECRETS:
            self.assertTrue(fsafety.is_sensitive(path), path)
        for path in NOT_SECRET:
            self.assertFalse(fsafety.is_sensitive(path), path)

    def test_reading_the_command_history_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            history = Path(tmp, "PSReadLine", "ConsoleHost_history.txt")
            history.parent.mkdir()
            history.write_text("login --password x", encoding="utf-8")
            with self.assertRaises(fsafety.SafetyError):
                fsafety.resolve_for_read(str(history))
            self.assertEqual([os.path.basename(p) for p, _own in fsafety.sensitive_files_in_command('type "%s"' % history)], [history.name])


class TestCommands(unittest.TestCase):
    def test_the_extension_does_not_change_the_verdict(self):
        """带不带 .exe、写不写全路径，是同一个程序。"""
        for name, rest in (("sc", "stop foo"), ("reg", "add HKCU\\x /v y"), ("net", "user bob x /add"), ("netsh", "advfirewall reset"), ("git", "push"), ("git", "reset --hard"),
                           ("git", "status"), ("docker", "push me/app"), ("docker", "build ."), ("pip", "install x"), ("winget", "install x"), ("bcdedit", "/set testsigning on"),
                           ("vssadmin", "list shadows"), ("vssadmin", "delete shadows /all"), ("dism", "/online /get-features"), ("powercfg", "/h off"), ("cipher", "/w:C")):
            plain = [f(name + " " + rest, "D:\\proj", windows=True) for f in (fsafety.classify_command, fsafety.plan_confirm_kind)]
            for spelled in (name + ".exe", name.upper() + ".EXE", "C:\\tools\\" + name + ".exe", '"C:\\my tools\\' + name + '.exe"'):
                cmd = spelled + " " + rest
                self.assertEqual([f(cmd, "D:\\proj", windows=True) for f in (fsafety.classify_command, fsafety.plan_confirm_kind)], plain, cmd)

    def test_a_plan_does_not_skip_the_question(self):
        ran = []
        plan = list(tools._CODING_PLAN)
        self.addCleanup(lambda: tools._CODING_PLAN.__setitem__(slice(None), plan))
        with tempfile.TemporaryDirectory() as ws, mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ws}), \
                mock.patch.multiple(tools, _run_shell=lambda cmd, args: ran.append(cmd) or "RAN", _LAST_CWD="", _ATTENDED=True, _CONFIRMED_SHELL=None):
            tools._CODING_PLAN[:] = [{"text": "进行中", "status": "doing"}]
            for cmd in ('copy a.bat "%s"' % STARTUP, "vssadmin delete shadows /all /quiet", "sc.exe delete foo", "git.exe push"):
                reply = tools.tool_run_command({"command": cmd})
                self.assertIsInstance(reply, dict, cmd)
                self.assertEqual(reply["side"]["confirm"]["command"], cmd)
            self.assertEqual(ran, [])
            for cmd in ('dir "%s"' % STARTUP, "vssadmin list shadows", "git.exe status", "copy a.bat b.bat"):
                self.assertEqual(tools.tool_run_command({"command": cmd}), "RAN", cmd)

    def test_long_input_is_judged_quickly(self):
        for word in ("iwr ", "bcdedit ", "dism ", "powercfg ", "netsh int ", "wmic shadowcopy ", "WebClient ", "Start-BitsTransfer ", "Set-Content ", "GetFolderPath ",
                     "start menu\\programs\\startup ", "documents\\powershell\\", "sc \\\\a "):
            cmd = word * (4000 // len(word))
            started = time.perf_counter()
            cmdrules._writes_windows_startup(cmd)
            fsafety.classify_command(cmd, "D:\\proj", windows=True)
            self.assertLess(time.perf_counter() - started, 1, word)


if __name__ == "__main__":
    unittest.main()
