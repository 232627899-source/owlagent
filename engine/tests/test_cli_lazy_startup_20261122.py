# -*- coding: utf-8 -*-
import io
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

from owlagent_engine import cli, cli_studio


class TestCliLazyStartup20261122(unittest.TestCase):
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
