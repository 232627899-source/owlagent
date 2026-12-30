# -*- coding: utf-8 -*-
"""跑命令时 python 缺库要点明用的是哪个 python（2026-09-26 本机自检 F-17：模型当成本系统自带的那个、误判环境里没有这个库）。
2026-09-27 用户拍板「跑命令默认用本系统自带的 Python」之后：命令开头写 python 就是本系统的——缺库回执写明是它、教 pip 装进用户库目录；
不是 python 的命令、或 python 没报缺库，不多嘴（写了别的 Python 的情形见 test_userpy_command_env）。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools, userpy  # noqa: E402


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


@unittest.skipUnless(os.name == "nt", "只在 Windows 上换成本系统的 Python")
class TestPythonMissingModuleHint(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_pyhint_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": self.tmp, "OWLAGENT_DATA_ROOTS": self.tmp})
        self._env.start()
        userpy._READY.clear()

    def tearDown(self):
        self._env.stop()
        userpy._READY.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_missing_module_names_which_python_ran(self):
        out = tools._run_shell('python -c "import owl_no_such_module_xyz"', {"cwd": "."})
        text = _text(out)
        self.assertIn("这条命令用的是本系统自带的 Python", text)
        self.assertIn(userpy.interpreter(), text, "写明是哪一个")
        self.assertIn("pip install", text)
        self.assertIn("还没装这个库", out["side"]["shell"].get("hint", ""))

    def test_other_failures_get_no_python_hint(self):
        self.assertNotIn("这条命令用的", _text(tools._run_shell('python -c "import sys; sys.exit(3)"', {"cwd": "."})))
        self.assertNotIn("这条命令用的", _text(tools._run_shell("echo No module named owl_no_such_module_xyz & exit /b 1", {"cwd": "."})))


if __name__ == "__main__":
    unittest.main()
