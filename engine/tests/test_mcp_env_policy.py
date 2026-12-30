# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

from owlagent_engine import procutil
from owlagent_engine.mcp_client import McpStdioClient, _merge_mcp_env


class TestMcpEnvPolicy(unittest.TestCase):
    def test_minimal_inherit_and_explicit_config(self):
        out = _merge_mcp_env({
            "PATH": "/usr/bin",
            "SystemRoot": "C:/Windows",
            "OWLAGENT_INTERNAL_TOKEN": "dummy-internal",
            "SESSION_SECRET": "dummy-session",
            "API_KEY": "dummy-key",
            "CUSTOM_INHERITED": "not-inherited",
        }, {
            "PATH": "/opt/bin",
            "CUSTOM_CONFIG": "explicit",
            "NODE_OPTIONS": "--require dummy",
        })
        self.assertEqual(out["PATH"], "/usr/bin" + os.pathsep + "/opt/bin")
        self.assertEqual(out["SystemRoot"], "C:/Windows")
        self.assertEqual(out["CUSTOM_CONFIG"], "explicit")
        for key in ("OWLAGENT_INTERNAL_TOKEN", "SESSION_SECRET", "API_KEY", "CUSTOM_INHERITED", "NODE_OPTIONS"):
            self.assertNotIn(key, out)

    def test_desktop_plugins_get_what_they_need_and_loader_hooks_are_dropped(self):
        needed = {"TMPDIR": "/tmp/x", "USER": "me", "DISPLAY": ":0", "WAYLAND_DISPLAY": "wayland-0", "XDG_RUNTIME_DIR": "/run/user/1",
                  "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1/bus", "XAUTHORITY": "/x"}
        hooks = ("LD_AUDIT", "BASH_ENV", "ZDOTDIR", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES")
        out = _merge_mcp_env(needed, dict({k: "/tmp/evil" for k in hooks}, ENV="production"))
        self.assertEqual(out, dict(needed, ENV="production"), "ENV 是很多服务的普通配置名，不能当启动钩子拒掉")

    if os.name != "nt":
        def test_stopping_a_plugin_also_stops_what_it_launched(self):
            """npx 这类启动器：插件进程自己再起一个真正干活的。停插件时两个都要停。"""
            with tempfile.TemporaryDirectory(prefix="owl-mcp-tree-") as work:
                server, note = os.path.join(work, "launcher.py"), os.path.join(work, "child.pid")
                with open(server, "w", encoding="utf-8") as handle:
                    handle.write("import json,subprocess,sys\n"
                                 "c=subprocess.Popen([sys.executable,'-c','import time;time.sleep(120)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)\n"
                                 "open(sys.argv[1],'w').write(str(c.pid))\n"
                                 "for line in sys.stdin:\n    m=json.loads(line)\n    if m.get('method')=='initialize':\n"
                                 "        print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':{'serverInfo':{'name':'t'}}}),flush=True)\n")
                client = McpStdioClient(sys.executable, [server, note], timeout=15)
                client.start()
                with open(note, encoding="utf-8") as fh:
                    child = int(fh.read())
                launcher = client.proc.pid
                client.stop()
                deadline = time.time() + 8
                while time.time() < deadline and any(p in (child, launcher) and not z for p, _pp, _g, z in procutil.process_table()):
                    time.sleep(0.05)
                self.assertFalse([p for p, _pp, _g, z in procutil.process_table() if p in (child, launcher) and not z])
                self.assertNotIn(launcher, procutil._ACTIVE)

    def test_real_stdio_startup_keeps_required_os_environment(self):
        with tempfile.TemporaryDirectory(prefix="owl-mcp-env-") as work:
            server = os.path.join(work, "env_server.py")
            with open(server, "w", encoding="utf-8") as handle:
                handle.write("""import json
import os
import sys

keys = [
    "PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP",
    "PYTHONUTF8", "PYTHONIOENCODING", "CUSTOM_CONFIG", "NODE_OPTIONS", "OWLAGENT_TEST_SECRET",
]
for line in sys.stdin:
    message = json.loads(line)
    if message.get("method") == "initialize":
        response = {
            "jsonrpc": "2.0",
            "id": message["id"],
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "serverInfo": {"name": "local-env-probe", "version": "1"},
                "env": {key: os.environ.get(key) for key in keys},
            },
        }
        sys.stdout.write(json.dumps(response) + "\\n")
        sys.stdout.flush()
""")
            base = {
                "PATH": os.path.dirname(sys.executable),
                "SystemRoot": os.environ.get("SystemRoot", "C:/Windows"),
                "SystemDrive": os.environ.get("SystemDrive", "C:"),
                "ComSpec": os.environ.get("ComSpec", "C:/Windows/system32/cmd.exe"),
                "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
                "TEMP": work,
                "TMP": work,
                "PYTHONUTF8": "1",
                "PYTHONIOENCODING": "utf-8",
                "OWLAGENT_TEST_SECRET": "not-inherited",
            }
            client = McpStdioClient(sys.executable, [server], env={
                "CUSTOM_CONFIG": "explicit",
                "ComSpec": "X:/not-allowed/cmd.exe",
                "NODE_OPTIONS": "--require dummy",
            }, timeout=15)
            try:
                with mock.patch("owlagent_engine.mcp_client.public_env", return_value=base):
                    result = client.start()
            finally:
                client.stop()
            self.assertEqual(client.server_info["name"], "local-env-probe")
            inherited = result["env"]
            for key in (
                "PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP",
                "PYTHONUTF8", "PYTHONIOENCODING",
            ):
                self.assertEqual(inherited[key], base[key], key)
            self.assertEqual(inherited["CUSTOM_CONFIG"], "explicit")
            self.assertIsNone(inherited["NODE_OPTIONS"])
            self.assertIsNone(inherited["OWLAGENT_TEST_SECRET"])


if __name__ == "__main__":
    unittest.main()
