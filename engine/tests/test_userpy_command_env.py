# -*- coding: utf-8 -*-
"""跑命令默认用本系统自带的 Python（2026-09-27 用户拍板）——全部真跑子进程：
  ① 命令里的 python 就是本系统的那个；python3 / pip 经小壳转给它，退出码原样；
  ② 脚本 import 同目录的文件照常（安装包里的精简版 Python 靠 ._pth 起步、原本不认——用一份现造的精简版实测）；
  ③ pip 装的库进用户库目录，本系统自己的库一个都动不了（卸不掉、--user 不许）；装完马上 import 得到；
  ④ 这台电脑上别的 Python 带着同一套环境变量也原样（钩子不认它、还把它自己的 sitecustomize 接着载入）；
  ⑤ 缺库回执按「用的是哪个 Python」给对下一步。
"""
import base64
import glob
import hashlib
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402  先导 tools（族模块反过来 import 它，先导族模块会循环导入）
from owlagent_engine import cmdtools, userpy  # noqa: E402
from owlagent_engine.procutil import decode_output, public_env  # noqa: E402

ENGINE_DIR = str(Path(__file__).resolve().parent.parent)
WIN = os.name == "nt"


def _wheel(folder, name="owl_demo_lib", version="0.1"):
    """离线造一个最小的纯 Python 轮子（带一个命令行入口），pip 装它不联网。"""
    info = "%s-%s.dist-info" % (name, version)
    files = {
        "%s/__init__.py" % name: "VALUE = 'demo-ok'\ndef main():\n    print('demo-cli', VALUE)\n",
        info + "/METADATA": "Metadata-Version: 2.1\nName: %s\nVersion: %s\n" % (name.replace("_", "-"), version),
        info + "/WHEEL": "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        info + "/entry_points.txt": "[console_scripts]\nowl-demo-cli = %s:main\n" % name,
    }
    rec = ["%s,sha256=%s,%d" % (k, base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).rstrip(b"=").decode(), len(v.encode())) for k, v in files.items()]
    files[info + "/RECORD"] = "\n".join(rec + [info + "/RECORD,,"]) + "\n"
    path = os.path.join(folder, "%s-%s-py3-none-any.whl" % (name, version))
    with zipfile.ZipFile(path, "w") as z:
        for k, v in files.items():
            z.writestr(k, v)
    return path


KEEP = r"C:\keep\me" if WIN else "/keep/me"
LIB = ("Lib", "site-packages") if WIN else ("lib", "python%d.%d" % sys.version_info[:2], "site-packages")


class _Base(unittest.TestCase):
    """每条用例一个临时数据根（用户库目录落在这里）+ 一个临时项目目录。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_userpy_")
        self.data = os.path.join(self.tmp, "data")
        self.proj = os.path.join(self.tmp, "proj")
        os.makedirs(self.proj)
        Path(self.proj, "helper.py").write_text("VALUE = 42\n", encoding="utf-8")
        Path(self.proj, "main.py").write_text("import helper\nprint('helper', helper.VALUE)\n", encoding="utf-8")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": self.data, "OWLAGENT_APP_DATA": self.data, "OWLAGENT_FS_ROOT": self.proj})
        self._env.start()
        userpy._READY.clear()

    def tearDown(self):
        self._env.stop()
        userpy._READY.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_cmd(self, cmd, env, cwd=None):
        env = dict(env)  # 与 tools._run_shell 同一口径：子进程按 UTF-8 输出（路径里有中文时才解得对）
        env.setdefault("PYTHONUTF8", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        p = subprocess.run(cmd, shell=True, env=env, cwd=cwd or self.proj, capture_output=True, timeout=300)
        return p.returncode, decode_output(p.stdout).strip(), decode_output(p.stderr).strip()


class TestCommandEnv(_Base):
    def test_path_markers_and_shims(self):
        env = userpy.command_env({"PATH": KEEP})
        root = userpy.env_root()
        self.assertTrue(root.startswith(os.path.join(self.data, "python-env")), root)
        parts = env["PATH"].split(os.pathsep)
        self.assertEqual(parts[:2], [os.path.join(root, "Scripts" if WIN else "bin"), os.path.dirname(userpy.interpreter())])
        self.assertEqual(parts[-1], KEEP, "原来的 PATH 一段不少、排在后面")
        self.assertEqual(env["OWLAGENT_PYENV"], root)
        self.assertEqual(env["OWLAGENT_PYENV_PY"], userpy.interpreter())
        self.assertEqual(env["OWLAGENT_PYENV_VER"], "%d.%d" % sys.version_info[:2])
        self.assertEqual(env["PIP_DISABLE_PIP_VERSION_CHECK"], "1", "pip 不每次联网问新版")
        for rel, body in userpy._FILES.items():
            with open(os.path.join(root, rel), "rb") as f:
                data = f.read()
            self.assertEqual(data, body.encode("ascii"))
            if not WIN and rel.startswith("bin"):
                self.assertTrue(os.access(os.path.join(root, rel), os.X_OK), "小壳要能执行：" + rel)
            if rel.endswith(".cmd"):
                self.assertTrue(data.endswith(b"\r\n") and b"\n" not in data[:-1] and b"goto" not in data.lower() and b"chcp" not in data.lower())
        if not userpy._lean():
            self.assertEqual(env["PYTHONPATH"].split(os.pathsep)[0], userpy.HOOK_DIR, "常规 Python 靠 PYTHONPATH 载入钩子")

    def test_tampered_files_are_restored(self):
        userpy.command_env({"PATH": ""})
        cfg = os.path.join(userpy.env_root(), "pyvenv.cfg")
        Path(cfg).write_text("include-system-site-packages = true\n", encoding="utf-8")
        userpy._READY.clear()
        userpy.command_env({"PATH": ""})
        self.assertEqual(Path(cfg).read_text(encoding="utf-8"), "include-system-site-packages = false\n", "被改成允许 --user 的要改回来")

    def test_cannot_prepare_keeps_env_as_is(self):
        os.makedirs(self.data)
        Path(self.data, "python-env").write_text("我是个文件、不是目录", encoding="utf-8")  # 用户库目录建不出来
        env = {"PATH": KEEP}
        self.assertEqual(userpy.command_env(env), env, "铺不好就照旧，绝不半截")

    def test_lean_python_without_hook_entry_is_not_switched(self):
        rest = [p for p in sys.path if p and userpy._key(p) != userpy._key(ENGINE_DIR)]
        with mock.patch.object(userpy, "_lean", return_value=True), mock.patch.object(sys, "path", rest):
            self.assertFalse(userpy.switched(), "精简版载不到钩子入口：不换")
            self.assertEqual(userpy.command_env({"PATH": "x"}), {"PATH": "x"})


class TestRealCommands(_Base):
    def test_default_python_is_ours_and_siblings_import(self):
        env = userpy.command_env(public_env())
        c, o, e = self.run_cmd('python -c "import sys; print(sys.executable)"', env)
        self.assertEqual((c, userpy._key(o)), (0, userpy._key(userpy.interpreter())), e)
        c, o, e = self.run_cmd("python main.py", env)
        self.assertEqual((c, o), (0, "helper 42"), e)
        c, o, e = self.run_cmd('python3 -c "import sys; print(sys.version_info[:2]); sys.exit(4)"', env)
        self.assertEqual((c, o), (4, str(sys.version_info[:2])), "python3 经小壳也是本系统的，退出码原样")
        c, o, e = self.run_cmd('python -c "import sys; print(sys.prefix)"', env)
        self.assertEqual(userpy._key(o), userpy._key(userpy.env_root()), "sys.prefix 指到用户库目录")
        c, o, e = self.run_cmd('python -c "import sys; print(chr(10).join(p for p in sys.path if p))"', env)
        self.assertNotIn(userpy._key(userpy.HOOK_DIR), [userpy._key(p) for p in o.splitlines()], "钩子目录只为载入它，不留在查找路径里")

    def test_pip_goes_to_user_env_and_system_libs_are_protected(self):
        spec = importlib.util.find_spec("pip")  # 只查在不在、不 import（依赖锁对账按 import 语句认三方库；pip 不是引擎的依赖）
        if spec is None or not spec.origin:
            self.skipTest("本系统的 Python 没有 pip")
        engine_libs = os.path.dirname(os.path.dirname(os.path.abspath(spec.origin)))
        env = userpy.command_env(public_env())
        root = userpy.env_root()
        sp = os.path.join(root, *LIB)
        probe = ("from pip._internal.locations import get_scheme; from pip._internal.utils.misc import is_local, normalize_path; "
                 "from pip._internal.utils.virtualenv import virtualenv_no_global; import pip, os; "
                 "print(get_scheme('x').purelib); print(is_local(normalize_path(os.path.dirname(os.path.dirname(pip.__file__))))); print(virtualenv_no_global())")
        c, o, e = self.run_cmd('python -c "%s"' % probe, env)
        lines = o.splitlines()
        self.assertEqual(c, 0, e)
        self.assertEqual(userpy._key(lines[0]), userpy._key(sp), "pip 往用户库目录装")
        self.assertEqual(lines[1:], ["False", "True"], "本系统的库在 pip 眼里是「环境外」（卸不掉）、--user 不许")
        # 上面三条都对了才真装（万一钩子失灵，绝不往本系统的环境里装东西）
        whl = _wheel(self.tmp)
        c, o, e = self.run_cmd('pip install --no-index "%s"' % whl, env)
        self.assertEqual(c, 0, o + e)
        self.assertTrue(os.path.isdir(os.path.join(sp, "owl_demo_lib")))
        self.assertFalse(glob.glob(os.path.join(engine_libs, "owl_demo_lib*")), "本系统的库目录里一个文件都没多")
        self.assertEqual(self.run_cmd('python -c "import owl_demo_lib; print(owl_demo_lib.VALUE)"', env)[1], "demo-ok", "装完马上 import 得到")
        self.assertEqual(self.run_cmd("owl-demo-cli", env)[1], "demo-cli demo-ok", "装出来的命令行入口在 PATH 上")
        self.assertIn("现有 1 个", userpy.describe(), "体检那句数得出用户自己装了几个库")
        c, o, e = self.run_cmd("pip uninstall -y owl-demo-lib", env)
        self.assertEqual(c, 0, o + e)
        self.assertFalse(os.path.isdir(os.path.join(sp, "owl_demo_lib")), "自己装的能卸")
        c, o, e = self.run_cmd('pip install --no-index --user "%s"' % whl, env)
        self.assertNotEqual(c, 0, "--user 会装进本系统自己也加载的目录：真跑也要被拒")

    if not WIN:  # 单引号、换行分段、shebang 是 macOS / Linux 的写法
        def test_posix_shell_forms(self):
            data = os.path.join(self.tmp, "数据 目录")  # 主目录、安装位置里常有空格和中文
            with mock.patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": data, "OWLAGENT_APP_DATA": data}):
                self._check_posix_shell_forms()

        def _check_posix_shell_forms(self):
            env = userpy.command_env(public_env())
            c, o, e = self.run_cmd("python3.%d -c 'import sys; print(sys.prefix)'" % sys.version_info[1], env)
            self.assertEqual((c, userpy._key(o)), (0, userpy._key(userpy.env_root())), "带小版本号的写法也是本系统的：" + e)
            script = Path(self.proj, "带 空格.py")
            script.write_text("#!/usr/bin/env python3\nimport sys\nprint(sys.argv[1], sys.stdin.read())\n", encoding="utf-8")
            script.chmod(0o755)
            c, o, e = self.run_cmd("echo 管道 | './带 空格.py' '参 数'", env)
            self.assertEqual((c, o), (0, "参 数 管道"), "env python3 开头的脚本照常：" + e)
            notes = userpy.python_notes("cd x\npython3 -c 'import owl_nope_mod; print(1)'", "", "No module named 'owl_nope_mod'", env, 1)
            self.assertIn("pip install", " ".join(s for s, _h in notes), "换行、单引号里的分号都要切对")
            c, o, e = self.run_cmd('pip install --no-index "%s" && owl-demo-cli' % _wheel(self.tmp), env)
            self.assertEqual((c, o.splitlines()[-1]), (0, "demo-cli demo-ok"), "装出来的命令行入口能跑：" + e)

    def test_other_python_is_left_alone_and_its_sitecustomize_still_loads(self):
        other = os.path.join(self.tmp, "other_sc")
        os.makedirs(other)
        Path(other, "sitecustomize.py").write_text("import sys\nsys.stderr.write('OTHER-SC\\n')\n", encoding="utf-8")
        env = userpy.command_env(public_env())
        env["PYTHONPATH"] = os.pathsep.join([userpy.HOOK_DIR, other])
        other_python = os.environ.get("OWLAGENT_TEST_EXTERNAL_PYTHON")
        expected_prefix = sys.prefix
        if other_python:
            # 发行包的 ._pth 会隔离 PYTHONPATH。验收时可传入另一套普通 Python，直接检验两个解释器。
            self.assertTrue(Path(other_python).is_absolute() and Path(other_python).is_file())
            self.assertFalse(os.path.samefile(other_python, sys.executable), "需要另一套普通 Python")
            def inspect(*options):
                return subprocess.run(
                    [other_python, *options, "-X", "utf8", "-c", "import sys; print(sys.prefix)"],
                    env=env, cwd=self.proj, capture_output=True, encoding="utf-8", timeout=300,
                )

            isolated = inspect("-I")
            self.assertEqual(isolated.returncode, 0, isolated.stderr)
            self.assertNotIn("OTHER-SC", isolated.stderr, "隔离模式忽略 PYTHONPATH")
            expected_prefix = isolated.stdout.strip()
            self.assertTrue(expected_prefix)
            self.assertNotEqual(userpy._key(expected_prefix), userpy._key(sys.prefix))
            plain = inspect()
            c, o, e = plain.returncode, plain.stdout.strip(), plain.stderr.strip()
        else:
            env["OWLAGENT_PYENV_BASE"] = os.path.join(self.tmp, "somewhere-else")  # 装成「不是本系统那个 Python」
            c, o, e = self.run_cmd('python -c "import sys; print(sys.prefix)"', env)
        self.assertEqual(c, 0, e)
        self.assertIn("OTHER-SC", e, "别的 Python 自己的 sitecustomize 照样载入")
        self.assertNotIn("Error in sitecustomize", e)
        self.assertEqual(userpy._key(o), userpy._key(expected_prefix), "外部 Python 保留自己的前缀")

    def test_hook_runs_once_when_engine_dir_is_also_on_pythonpath(self):
        env = userpy.command_env(public_env())
        seen = []
        for path in (userpy.HOOK_DIR, os.pathsep.join([userpy.HOOK_DIR, ENGINE_DIR])):  # 后一种是子代理的命令：引擎目录也在 PYTHONPATH 上
            env["PYTHONPATH"] = path
            c, o, e = self.run_cmd('python -c "import site, sys; print(site.PREFIXES.count(sys.prefix))"', env)
            self.assertEqual(c, 0, e)
            seen.append(o)
        self.assertEqual(seen[0], seen[1], "钩子只跑一遍（引擎目录那个入口不再转回来）")  # 起步就有几个，各种 Python 不一样


def _make_lean(folder):
    """现造一份「._pth 起步」的精简版 Python（与安装包里 runtime\\python 同一种起步方式）：拷解释器与几只 DLL，._pth 列标准库、库目录与引擎目录。"""
    base = sys.base_prefix
    tag = "python%d%d" % sys.version_info[:2]
    need = ["python.exe", tag + ".dll", "python3.dll"]
    if not all(os.path.isfile(os.path.join(base, n)) for n in need) or not os.path.isdir(os.path.join(base, "Lib")):
        return None
    lean = os.path.join(folder, "lean")
    os.makedirs(lean)
    for n in need + [os.path.basename(p) for p in glob.glob(os.path.join(base, "vcruntime*.dll"))]:
        shutil.copy2(os.path.join(base, n), os.path.join(lean, n))
    libs = [p for p in sys.path if os.path.basename(p.rstrip("\\/")).lower() == "site-packages"]
    lines = [os.path.join(base, tag + ".zip"), os.path.join(base, "DLLs"), os.path.join(base, "Lib"), base] + libs + [ENGINE_DIR, "import site"]
    Path(lean, tag + "._pth").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return lean


@unittest.skipUnless(WIN, "只在 Windows 上换")
class TestLeanPython(_Base):
    """安装包里的精简版：._pth 起步＝隔离模式。不装钩子时脚本 import 同目录的文件报找不到；带上跑命令的环境就照常。"""

    def setUp(self):
        super().setUp()
        self.lean = _make_lean(self.tmp)
        if not self.lean:
            self.skipTest("这台机器的 Python 布局造不出精简版")
        self.py = os.path.join(self.lean, "python.exe")
        self.root = os.path.join(self.data, "python-env", "lean")
        os.makedirs(os.path.join(self.root, "Scripts"))
        self.env = self._lean_env()

    def _lean_env(self):
        """跑命令给精简版的环境：与 userpy.command_env 同一套挂法，底子是 public_env()（此刻的进程环境）。"""
        env = public_env()
        env["PATH"] = os.pathsep.join([os.path.join(self.root, "Scripts"), self.lean, env.get("PATH", "")])
        env.update(OWLAGENT_PYENV=self.root, OWLAGENT_PYENV_BASE=self.lean, OWLAGENT_PYENV_VER="%d.%d" % sys.version_info[:2], OWLAGENT_PYENV_PY=self.py)
        env.pop("PYTHONPATH", None)
        return env

    def test_without_hook_env_it_is_isolated(self):
        raw = {k: v for k, v in self.env.items() if not k.startswith("OWLAGENT_PYENV")}
        c, o, e = self.run_cmd('"%s" main.py' % self.py, raw)
        self.assertNotEqual(c, 0, "对照组：精简版本来不认脚本所在目录")
        self.assertIn("No module named 'helper'", e)
        c, o, e = self.run_cmd('"%s" -c "import sys; print(sys.prefix)"' % self.py, raw)
        self.assertEqual(userpy._key(o), userpy._key(self.lean), "没有跑命令的环境：引擎等其它进程原样")

    def test_hook_restores_normal_python_behaviour(self):
        c, o, e = self.run_cmd("python main.py", self.env)
        self.assertEqual((c, o), (0, "helper 42"), e)
        c, o, e = self.run_cmd('python -c "import helper; print(helper.VALUE)"', self.env)
        self.assertEqual((c, o), (0, "42"), "-c 认当前目录")
        c, o, e = self.run_cmd('python -c "import sys; print(repr(sys.path[0]))"', self.env)
        self.assertEqual(o, "''", "-c 时第一项与常规 Python 一样是空串")
        Path(self.proj, "p0.py").write_text("import sys\nprint(sys.path[0])\n", encoding="utf-8")
        c, o, e = self.run_cmd("python -m p0", self.env)
        self.assertEqual((c, userpy._key(o)), (0, userpy._key(self.proj)), "-m 时第一项与常规 Python 一样是当前目录的完整路径：" + e)
        c, o, e = self.run_cmd('python -P -c "import helper"', self.env)
        self.assertNotEqual(c, 0, "用户自己写了 -P：照用户的")
        c, o, e = self.run_cmd('python -I -c "import helper"', self.env)
        self.assertNotEqual(c, 0, "用户自己写了 -I：照用户的")
        extra = os.path.join(self.tmp, "extra")
        os.makedirs(extra)
        Path(extra, "ppmod.py").write_text("X = 7\n", encoding="utf-8")
        c, o, e = self.run_cmd('set "PYTHONPATH=%s" && python -c "import ppmod; print(ppmod.X)"' % extra, self.env)
        self.assertEqual((c, o), (0, "7"), "认 PYTHONPATH：" + e)
        c, o, e = self.run_cmd('set "PYTHONPATH=%s" && python -E -c "import ppmod"' % extra, self.env)
        self.assertNotEqual(c, 0, "用户写了 -E：不认 PYTHONPATH")
        c, o, e = self.run_cmd('python -c "import sys; print(sys.prefix)"', self.env)
        self.assertEqual(userpy._key(o), userpy._key(self.root), "用户库目录照样挂上")
        c, o, e = self.run_cmd('python -c "import sys; print(chr(10).join(p for p in sys.path if p))"', self.env)
        keys = [userpy._key(p) for p in o.splitlines()]
        mine = keys.index(userpy._key(os.path.join(self.root, "Lib", "site-packages")))
        theirs = [i for i, k in enumerate(keys) if k.endswith("site-packages") and i != mine]
        self.assertTrue(theirs and mine < theirs[0], "用户自己装的库排在本系统的库前面（升级过的版本才生效）：%s" % o)


    def test_engine_skips_user_site_but_commands_still_see_it(self):
        appdata = os.path.join(self.tmp, "appdata")
        us = os.path.join(appdata, "Python", "Python%d%d" % sys.version_info[:2], "site-packages")
        os.makedirs(us)
        Path(us, "owl_usersite_probe.py").write_text("VALUE = 'from-user-site'\n", encoding="utf-8")
        c, o, e = self.run_cmd('python -c "import owl_usersite_probe"', dict(self.env, APPDATA=appdata))
        self.assertEqual(c, 0, "对照：精简版本来就会读用户目录里的库（这正是要给引擎堵上的）：" + e)
        eng = {k: v for k, v in self.env.items() if not k.startswith("OWLAGENT_PYENV")}
        eng.update(APPDATA=appdata, PYTHONNOUSERSITE="1", OWLAGENT_ENGINE_NOUSERSITE="1")  # 后端拉起引擎时加的
        c, o, e = self.run_cmd('"%s" -c "import owl_usersite_probe"' % self.py, eng)
        self.assertNotEqual(c, 0, "引擎自己：用户目录里的库读不到")
        with mock.patch.dict(os.environ, {"APPDATA": appdata, "PYTHONNOUSERSITE": "1", "OWLAGENT_ENGINE_NOUSERSITE": "1"}):
            env = self._lean_env()  # 引擎进程里给命令拼环境：public_env 认标记摘掉
        self.assertNotIn("PYTHONNOUSERSITE", env)
        c, o, e = self.run_cmd('python -c "import owl_usersite_probe; print(owl_usersite_probe.VALUE)"', env)
        self.assertEqual((c, o), (0, "from-user-site"), "命令里照旧读得到用户自己装的库：" + e)


class TestEngineOnlySwitches(unittest.TestCase):
    """后端给引擎自己加的「不读用户目录里的库」只管引擎：交给命令 / 插件的环境带标记才摘，用户自己设的原样。"""

    def test_public_env_strips_only_what_the_backend_added(self):
        env = public_env({"PYTHONNOUSERSITE": "1", "owlagent_engine_nousersite": "1", "KEEP": "x"})
        self.assertNotIn("PYTHONNOUSERSITE", env)
        self.assertFalse([k for k in env if k.upper() == "OWLAGENT_ENGINE_NOUSERSITE"], "标记本身也不往下传")
        self.assertEqual(env["KEEP"], "x")
        self.assertEqual(public_env({"PYTHONNOUSERSITE": "1", "KEEP": "x"})["PYTHONNOUSERSITE"], "1", "用户自己设的：原样")


class TestPythonNotes(_Base):
    def _say(self, notes):
        return " ".join(s for s, _h in notes)

    def test_default_python_missing_lib_teaches_pip_into_user_env(self):
        env = userpy.command_env(public_env())
        notes = userpy.python_notes('python -c "import owl_nope_mod"', "", "ModuleNotFoundError: No module named 'owl_nope_mod'", env, 1)
        say = self._say(notes)
        self.assertIn("本系统自带的 Python", say)
        self.assertIn("pip install", say)
        self.assertIn(os.path.join(userpy.env_root(), *LIB), say, "说清装到哪")
        self.assertEqual(notes[0][1], "本系统的 Python 还没装这个库，pip install 装上再跑")

    def test_not_pip_installable_module_points_to_machine_python(self):
        env = userpy.command_env(public_env())
        say = self._say(userpy.python_notes('python -c "import tkinter"', "", "No module named 'tkinter'", env, 1))
        self.assertIn("不是 pip 能装的库", say)
        self.assertNotIn("先 pip install", say)

    def test_machine_python_missing_lib_that_we_have(self):
        say = self._say(userpy.python_notes("py x.py", "", "No module named 'json'", None, 1))
        self.assertIn("本系统自带的 Python", say)
        self.assertIn("直接写 python", say)
        say = self._say(userpy.python_notes(r'"C:\Other\python.exe" x.py', "", "No module named 'owl_nope_mod'", None, 1))
        self.assertIn(r"C:\Other\python.exe", say)
        self.assertIn("缺 owl_nope_mod", say)

    def test_user_install_and_uninstall_refusals(self):
        say = self._say(userpy.python_notes("pip install --user x", "", "ERROR: Can not perform a '--user' install. User site-packages are not visible in this virtualenv.", None, 1))
        self.assertIn("去掉 --user", say)
        notes = userpy.python_notes("pip uninstall -y numpy", "Not uninstalling numpy at c:\\rt\\lib\\site-packages, outside environment C:\\d", "", None, 0)
        self.assertIn("卸不掉", self._say(notes), "退出码 0 也要点破：没卸掉")
        cmd = "pip install -U numpy"
        result = "Not uninstalling numpy at c:\\rt, outside environment C:\\d\nSuccessfully installed numpy"
        # 不依赖运行测试的终端是否已激活虚拟环境。外部 pip 和应用管理的 pip 给出的安装位置不同。
        external = {"PATH": self.proj}
        self.assertEqual(userpy.python_notes(cmd, result, "", external, 0), [],
                         "升级时那句是正常过程，不应把外部 pip 当成本系统的 pip")
        managed = userpy.command_env(public_env())
        notes = userpy.python_notes(cmd, result, "", managed, 0)
        self.assertEqual(len(notes), 1)
        self.assertIn(userpy.library_dir(), self._say(notes))
        self.assertNotIn("卸不掉", self._say(notes), "更新成功时只报告安装位置")

    def test_quiet_when_nothing_to_say(self):
        self.assertEqual(userpy.python_notes("python x.py", "", "No module named 'json'", None, 0), [], "命令成功了不多嘴")
        self.assertEqual(userpy.python_notes("echo hi", "", "No module named 'owl_nope_mod'", None, 1), [], "不是 python 跑的、本系统也没有：不说")
        self.assertFalse(userpy._engine_has("owlagent_engine"), "引擎自己的源码包不算「本系统的库」")
        self.assertTrue(userpy._engine_has("json"))

    def test_cmd_err_notes_wiring(self):
        self.assertTrue(cmdtools._cmd_err_notes("", "No module named 'json'", "py x.py", None, 1))
        self.assertEqual(cmdtools._cmd_err_notes("", "PermissionError: [Errno 13] x", "", None, 0), [], "成功的命令不配报错说明")


@unittest.skipUnless(WIN, "只在 Windows 上换")
class TestRunShellWiring(_Base):
    def test_run_command_uses_our_python_and_names_it_when_a_lib_is_missing(self):
        out = tools._run_shell('python -c "import sys; print(sys.executable)"', {"cwd": "."})
        text = out.get("text", "") if isinstance(out, dict) else out
        self.assertIn(userpy.interpreter(), text, "run_command 里的 python 就是本系统的")
        out = tools._run_shell('python -c "import owl_nope_mod_x"', {"cwd": "."})
        text = out.get("text", "") if isinstance(out, dict) else out
        self.assertIn("本系统自带的 Python", text)
        self.assertIn("还没装这个库", out["side"]["shell"].get("hint", ""))
        out = tools._run_shell('python -c "print(chr(78) + \'o module named json\')"', {"cwd": "."})
        text = out.get("text", "") if isinstance(out, dict) else out
        self.assertIn("No module named json", text)
        self.assertNotIn("本系统自带的 Python", text, "命令成功了，输出里碰巧有这几个字也不多嘴")

    def test_checkup_names_the_command_python(self):
        from owlagent_engine import checkuptool

        self.assertIn(userpy.describe(), checkuptool._round_note())
        self.assertIn("跑命令时的 python", userpy.describe())


if __name__ == "__main__":
    unittest.main()
