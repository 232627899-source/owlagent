# -*- coding: utf-8 -*-
"""依赖锁对账门禁（2026-08-30）：引擎/测试/整理器代码里 import 的三方库 × requirements.lock 全量核对。
缘起：lock 曾漏锁 httpx/qrcode/pillow-heif/lxml/pycryptodomex 五个——全靠跑法差异或人工对账偶然发现，
其中 pycryptodomex 缺了会让微信解密**静默降级**。本门禁把「代码用了什么库」钉进测试：
谁加新依赖不进 lock，当场红。纯读文件·不装任何东西·离线可跑。"""
import ast
import os
import re
import subprocess
import sys
import unittest

try:
    import tomllib
except ModuleNotFoundError:
    import tomli as tomllib

ENGINE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ENGINE_ROOT)

# import 名 → pip 包名 的已知映射（包名≠import 名的正常情况·甄别过的全部）
NAME_MAP = {
    "PIL": "Pillow",
    "docx": "python-docx",
    "pptx": "python-pptx",
    "pdfminer": "pdfminer.six",
    "Cryptodome": "pycryptodomex",
    "bs4": "beautifulsoup4",
}


def _plugin_local_modules():
    """Map each plugin root to the module names that its scripts can import locally."""
    found = {}
    plugin_root = os.path.join(ENGINE_ROOT, "owlagent_engine", "plugins")
    for root, dirs, files in os.walk(plugin_root):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        if "plugin.json" not in files:
            continue
        local = set()
        for dp, dn, fns in os.walk(root):
            dn[:] = [d for d in dn if d != "__pycache__"]
            local.update(fn[:-3] for fn in fns if fn.endswith(".py"))
        found[root] = local
    return found


def _optional_packages():
    with open(os.path.join(ENGINE_ROOT, "pyproject.toml"), "rb") as f:
        optional = tomllib.load(f)["project"].get("optional-dependencies", {})
    return {
        _requirement_key(req)[0]
        for name, requirements in optional.items()
        if name != "dev"
        for req in requirements
    }


# 仅 Blender --python 入口及它在 Blender 内加载的脚本可以引用这三个宿主模块。
# launcher.py 和 frame_store.py 同时在普通引擎中使用，仍然逐项查 requirements.lock。
_BLENDER_SCRIPTS = frozenset({
    "cinematography.py", "precision.py", "realistic.py", "industrial_finish.py",
    "surface_maps.py", "surface.py", "takes.py",
})
_BLENDER_MODULES = frozenset({"bpy", "bmesh", "mathutils"})


def _third_party_imports(bases=("owlagent_engine", "tests", "chatlog_organizer")):
    stdlib = set(getattr(sys, "stdlib_module_names", ())) | {"tomllib"}
    own = {"owlagent_engine", "tests", "chatlog_organizer"}
    plugin_locals = _plugin_local_modules()
    blender_root = os.path.join(ENGINE_ROOT, "owlagent_engine", "plugins", "showcase_animation")
    vehicle_host = os.path.join(ENGINE_ROOT, "owlagent_engine", "vehicle_scene.py")
    used = set()
    for base in bases:
        top_dir = os.path.join(ENGINE_ROOT, base)
        for dp, dn, fns in os.walk(top_dir):
            dn[:] = [d for d in dn if d != "__pycache__"]
            local = set()
            for root, names in plugin_locals.items():
                if os.path.commonpath([dp, root]) == root:
                    local.update(names)
            for fn in fns:
                if not fn.endswith(".py"):
                    continue
                try:
                    with open(os.path.join(dp, fn), encoding="utf-8", errors="replace") as src:
                        tree = ast.parse(src.read())
                except SyntaxError:
                    continue
                for node in ast.walk(tree):
                    names = []
                    if isinstance(node, ast.Import):
                        names = [a.name for a in node.names]
                    elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                        names = [node.module]
                    for n in names:
                        top = n.split(".")[0]
                        # vehicle_film.py 只通过 Blender --python 运行这个脚本。精确匹配宿主和模块名。
                        if n in ("bpy", "bpy_extras.object_utils", "mathutils") and os.path.join(dp, fn) == vehicle_host:
                            continue
                        if dp == blender_root and fn in _BLENDER_SCRIPTS and top in _BLENDER_MODULES:
                            continue
                        if top not in stdlib and top not in own and top not in local:
                            used.add(top)
    return used


def _locked_packages():
    out = set()
    with open(os.path.join(ENGINE_ROOT, "requirements.lock"), encoding="utf-8") as f:
        for ln in f:
            ln = ln.strip()
            if ln and not ln.startswith("#"):
                out.add(ln.split("==")[0].strip())
    return out


def _requirement_key(requirement):
    match = re.fullmatch(
        r"([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([^;\s]+)(?:\s*;\s*(.+))?",
        requirement.strip(),
    )
    if not match:
        raise ValueError(f"只支持精确锁定依赖，无法解析：{requirement}")
    name, version, marker = match.groups()
    normalized_name = name.lower().replace("-", "").replace("_", "").replace(".", "")
    normalized_marker = re.sub(r"[\s\"']+", "", marker or "")
    return normalized_name, version, normalized_marker


def _pyproject_requirements():
    with open(os.path.join(ENGINE_ROOT, "pyproject.toml"), "rb") as f:
        project = tomllib.load(f)["project"]
    runtime = {_requirement_key(req) for req in project.get("dependencies", [])}
    dev = {_requirement_key(req) for req in project.get("optional-dependencies", {}).get("dev", [])}
    return runtime, dev


def _locked_requirements():
    runtime = set()
    dev = set()
    with open(os.path.join(ENGINE_ROOT, "requirements.lock"), encoding="utf-8") as f:
        for ln in f:
            body, sep, note = ln.strip().partition("#")
            body = body.strip()
            if not body:
                continue
            target = dev if sep and re.search(r"(?i)(^|[\s#])dev-only\b", note) else runtime
            target.add(_requirement_key(body))
    return runtime, dev


class TestLockReconciliation(unittest.TestCase):
    def test_runtime_dependencies_match_pyproject(self):
        declared, _ = _pyproject_requirements()
        locked, _ = _locked_requirements()
        self.assertEqual(
            declared,
            locked,
            "pyproject 的运行时 dependencies 与 lock 的非 dev-only 项必须逐条同版本、同环境标记",
        )

    def test_dev_dependencies_match_pyproject(self):
        _, declared = _pyproject_requirements()
        _, locked = _locked_requirements()
        self.assertEqual(
            declared,
            locked,
            "pyproject 的 optional-dependencies.dev 与 lock 的 dev-only 项必须逐条同版本、同环境标记",
        )

    def test_every_third_party_import_is_locked(self):
        used = _third_party_imports()
        locked = _locked_packages()
        locked_norm = {p.lower().replace("-", "").replace("_", "").replace(".", "") for p in locked}
        allowed = locked_norm | _optional_packages()
        missing = []
        for imp in sorted(used):
            pkg = NAME_MAP.get(imp, imp)
            if pkg.lower().replace("-", "").replace("_", "").replace(".", "") not in allowed:
                missing.append(f"{imp}（包名 {pkg}）")
        self.assertEqual(
            missing, [],
            "代码 import 了三方库但 requirements.lock 没锁（受控 venv/打包环境会缺它——"
            "新加依赖请同步 requirements.lock 并在 engine/.venv 里 pip install）：\n  " + "\n  ".join(missing),
        )

    def test_vehicle_engine_works_without_blender_modules(self):
        result = subprocess.run(
            [sys.executable, "-c",
             "import sys; from owlagent_engine import vehicle_scene, vehicle_film, wheel_rig; "
             "assert not {'bpy','bpy_extras','mathutils'}.intersection(sys.modules); "
             "print(vehicle_film._layout({'output':'preview'})[0])"],
            capture_output=True, cwd=ENGINE_ROOT, timeout=25, check=True,
        )
        self.assertEqual(result.stdout.strip(), b"1")

    def test_plugin_requirements_match_optional_dependencies(self):
        import json
        with open(os.path.join(ENGINE_ROOT, "pyproject.toml"), "rb") as f:
            optional = tomllib.load(f)["project"].get("optional-dependencies", {})
        runtime, _ = _pyproject_requirements()
        roots = _plugin_local_modules()
        self.assertTrue(roots, "插件根目录识别失效")
        for root in roots:
            with open(os.path.join(root, "plugin.json"), encoding="utf-8") as f:
                manifest = json.load(f)
            plugin_id = manifest["id"]
            extra = manifest.get("python_extra", plugin_id)
            with open(os.path.join(root, "requirements.txt"), encoding="utf-8") as f:
                required = {_requirement_key(line) for line in f if line.strip() and not line.lstrip().startswith("#")}
            declared = {_requirement_key(req) for req in optional.get(extra, [])}
            self.assertEqual(required - runtime, declared, f"{plugin_id} 的按需依赖与 pyproject 声明不一致")

    def test_no_stale_lock_entries(self):
        """反向对账：lock 里的包要么被代码 import（含映射）、要么在白名单（工具/间接必需）。"""
        used = _third_party_imports()
        known = set(NAME_MAP.values()) | set(used)
        # 工具型/测试专用/显式平台的白名单（不是代码直接 import 但确需随包）
        whitelist = {"numpy", "pillow-heif", "qrcode"}
        stale = []
        for pkg in sorted(_locked_packages()):
            if pkg in whitelist:
                continue
            if pkg not in known:
                stale.append(pkg)
        # 只警示不强断（lock 里多一个包无害·占体积而已）——有 stale 打印提醒即可
        if stale:
            print(f"[lock对账] lock 有而代码未直接 import（传递/工具依赖·确认后可加白名单）：{stale}")

    def test_dev_only_entries_never_imported_by_runtime(self):
        """行尾「# dev-only」的口径（2026-09-10）：打包验证见到这个标记就不要求随包 Python 带它。
        所以这个标记只许打在「运行时代码一行都不 import」的库上——误标一个运行时要用的库，
        打包验证就会放过它、装出来的包缺件，而且没有任何检查看得见。判定口径与打包验证同一条：
        行内第一个 # 之后的注释里出现 dev-only 这个词。"""
        dev_only = set()
        with open(os.path.join(ENGINE_ROOT, "requirements.lock"), encoding="utf-8") as f:
            for ln in f:
                body, sep, note = ln.strip().partition("#")
                body = body.strip()
                if body and sep and re.search(r"(?i)(^|[\s#])dev-only\b", note):
                    dev_only.add(body.split("==")[0].strip())
        self.assertTrue(dev_only, "锁里一个 dev-only 都没解析出来——要么标记全丢了，要么这条测试的解析坏了，都不能当绿")
        norm = lambda p: p.lower().replace("-", "").replace("_", "").replace(".", "")
        runtime = {norm(NAME_MAP.get(imp, imp)) for imp in _third_party_imports(("owlagent_engine", "chatlog_organizer"))}
        wrong = sorted(p for p in dev_only if norm(p) in runtime)
        self.assertEqual(
            wrong, [],
            "这些库标了 # dev-only（随包不带），可引擎运行时代码 import 了它们——装出来的包会缺件：" + "、".join(wrong),
        )


if __name__ == "__main__":
    unittest.main()
