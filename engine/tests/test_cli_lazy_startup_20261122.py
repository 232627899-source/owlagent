# -*- coding: utf-8 -*-
import io
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

from owlagent_engine import cli, cli_studio, procutil


class TestCliLazyStartup20261122(unittest.TestCase):
    def test_chat_sets_blas_budget_before_tools_and_keeps_commands_independent(self) -> None:
        code = """
import json, os, sys
from owlagent_engine import cli, procutil
def report(args):
    internal = procutil.engine_env()
    public = procutil.public_env()
    print(json.dumps([internal.get('OPENBLAS_NUM_THREADS'),
                      public.get('OPENBLAS_NUM_THREADS'),
                      procutil.ENGINE_ONLY_BLAS in public,
                      'numpy' in sys.modules]))
cli.cmd_chat = cli.cmd_chat_serve = cli.cmd_version = report
cli.main()
"""
        env = dict(os.environ)
        for key in ("OPENBLAS_NUM_THREADS", "OPENBLAS_DEFAULT_NUM_THREADS", "GOTO_NUM_THREADS",
                    "OMP_NUM_THREADS", procutil.ENGINE_ONLY_BLAS, procutil.ENGINE_ONLY_PGROUP):
            env.pop(key, None)
        for command in ("chat", "chat-serve", "version"):
            with self.subTest(command=command):
                result = subprocess.run(
                    [sys.executable, "-B", "-c", code, command], cwd=os.path.dirname(os.path.dirname(__file__)),
                    env=env, capture_output=True, text=True, check=True, timeout=20,
                )
                self.assertEqual(json.loads(result.stdout), [None if command == "version" else "1", None, False, False])

    def test_user_blas_settings_survive_engine_and_plugin_handoffs(self) -> None:
        for key, value in (("OPENBLAS_NUM_THREADS", "1"), ("OPENBLAS_NUM_THREADS", "4"),
                           ("OPENBLAS_DEFAULT_NUM_THREADS", "3"), ("GOTO_NUM_THREADS", "2"), ("OMP_NUM_THREADS", "6")):
            with self.subTest(key=key, value=value), mock.patch.dict(os.environ, {key: value}, clear=True):
                procutil.prepare_process_env("chat-serve")
                for env in (procutil.engine_env(), procutil.public_env()):
                    self.assertEqual(env[key], value)
                    self.assertNotIn(procutil.ENGINE_ONLY_BLAS, env)
                    if key != "OPENBLAS_NUM_THREADS":
                        self.assertNotIn("OPENBLAS_NUM_THREADS", env)
        with mock.patch.dict(os.environ, {}, clear=True):
            procutil.prepare_process_env("chat")
            inherited = procutil.engine_env()
            self.assertNotIn("OPENBLAS_NUM_THREADS", procutil.public_env(inherited))
            inherited["OPENBLAS_NUM_THREADS"] = "8"
            self.assertEqual(procutil.public_env(inherited)["OPENBLAS_NUM_THREADS"], "8")

    def test_fast_entry_does_not_import_heavy_command_families(self) -> None:
        engine_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        code = (
            "import io, json, sys\n"
            "from contextlib import redirect_stdout\n"
            "from owlagent_engine import cli\n"
            "buf = io.StringIO()\n"
            "with redirect_stdout(buf):\n"
            "    cli.main(['version'])\n"
            "heavy = [m for m in (\n"
            "    'owlagent_engine.cli_studio',\n"
            "    'owlagent_engine.cli_ppt',\n"
            "    'owlagent_engine.cli_kb',\n"
            "    'owlagent_engine.cli_doc',\n"
            "    'owlagent_engine.cli_videoformat',\n"
            "    'owlagent_engine.cli_parser',\n"
            ") if m in sys.modules]\n"
            "print(json.dumps({'out': buf.getvalue().strip(), 'heavy': heavy}))\n"
        )
        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=engine_dir,
            capture_output=True,
            text=True,
            timeout=20,
            check=True,
        )
        data = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(data["heavy"], [], f"轻量入口不应提前导入重命令模块：{data['heavy']}")
        ver = json.loads(data["out"])
        self.assertEqual(ver.get("product"), cli.PRODUCT_NAME)

    def test_lazy_reexports_keep_identity_and_patch_contract(self) -> None:
        self.assertIs(cli._emit, cli_studio._emit)
        parser = cli.build_parser()
        self.assertIs(parser.parse_args(["studio-qa"]).func, cli.cmd_studio_qa)
        self.assertIs(parser.parse_args(["pptx2pdf"]).func, cli.cmd_pptx2pdf)

        orig = cli.cmd_pptx2pdf
        sentinel = lambda _args: None  # noqa: E731
        with mock.patch.object(cli, "cmd_pptx2pdf", sentinel):
            self.assertIs(cli.cmd_pptx2pdf, sentinel)
        self.assertIs(cli.cmd_pptx2pdf, orig)


if __name__ == "__main__":
    unittest.main()
