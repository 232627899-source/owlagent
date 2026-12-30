# -*- coding: utf-8 -*-
"""三维动画生成程序的引导器。

由随包的解释器直接运行（不是 OwlAgent 引擎的解释器，也不引用引擎的任何模块）：
    <随包解释器> -B -E -s -X utf8 launcher.py <生成程序的命令和参数>

它只做一件事：让**原样带过来、一个字没改**的生成程序，把片子、资料包、输出、日志放到 OwlAgent 给的工作目录里，
而程序本身、渲染内核、依赖库继续留在随包的位置——程序升级时重新同步一遍即可，这里不用跟着改。

环境变量（都由 OwlAgent 引擎设置）：
    OWL_A3D_HOME            随包的生成程序所在的文件夹（里面有 app、lib、runtime）
    OWL_A3D_DATA            工作目录（片子 / 资料包 / 输出 / 日志都在它下面）
    OWL_A3D_FFMPEG          视频处理组件；OWL_A3D_FFPROBE 是它的探测程序（与本系统共用一份，不重复带）
    OWL_A3D_LISTEN_MODEL    配音后做听写核对用的模型文件夹（没带就不设，配音照常）
    OWL_A3D_BLENDER / OWL_A3D_PYTHON / OWL_A3D_PYLIB
                            渲染内核、它自带的 Python、依赖库的位置（只在 macOS / Linux 上给；程序里写的是 Windows 的文件名）
    OWL_A3D_SPEECH_KEY      语音合成的密钥：只在要配音的那一步给；这里立刻从环境里取走，改放到程序自己认的那个名字上——
                            程序只把它交给配音那一个子进程，渲染等其他子进程拿不到；全程不落文件、不打印。
"""
import importlib
import os
import sys

NEEDED =("ROOT", "APP", "FILMS", "OUTPUT", "LOGS", "FFMPEG", "FFPROBE", "WHISPER", "KEY_VAR", "py_cmd")
OVERRIDES = (("FFMPEG", "OWL_A3D_FFMPEG"), ("FFPROBE", "OWL_A3D_FFPROBE"), ("WHISPER", "OWL_A3D_LISTEN_MODEL"),
             ("BLENDER", "OWL_A3D_BLENDER"), ("PYTHON", "OWL_A3D_PYTHON"), ("PYLIB", "OWL_A3D_PYLIB"))


def _fail(message):
    sys.stdout.write("没做成：" + message + "\n")
    sys.stdout.flush()
    return 3


def _same_file(one, other):
    """两种写法是不是同一个文件：先比路径，再问文件系统（大小写不敏感的盘、经链接绕过来的路径，光比字面认不出）。"""
    if os.path.normcase(os.path.abspath(one)) == os.path.normcase(os.path.abspath(other)):
        return True
    try:
        return os.path.samefile(one, other)
    except OSError:
        return False


def redirect(common, data, environ, launcher):
    """把生成程序的「数据位置」改指到 data；程序、渲染内核、依赖库的位置一概不动。返回缺少的名字（空＝成功）。"""
    missing = [name for name in NEEDED if not hasattr(common, name)]
    if missing:
        return missing
    common.ROOT = data
    for name in ("FILMS", "OUTPUT", "LOGS"):
        setattr(common, name, os.path.join(data, os.path.basename(getattr(common, name))))
    for name, variable in OVERRIDES:
        value = (environ.get(variable) or "").strip()
        if value:
            setattr(common, name, value)
    key = (environ.pop("OWL_A3D_SPEECH_KEY", "") or "").strip()
    if key:
        environ[common.KEY_VAR] = key
    driver = os.path.join(common.APP, "jsfilm.py")
    plain = common.py_cmd

    def py_cmd(args):
        # 程序有的步骤会再起一个自己（比如资料包里的动画）：让它也经过引导器，否则那一个会回到随包文件夹里找片子
        args = list(args)
        if args and _same_file(str(args[0]), driver):
            args[0] = launcher
        return plain(args)

    common.py_cmd = py_cmd
    # 放在场景路径和 --python 之前，保证正式渲染、预览和检查都受同一预算控制。
    threads = environ.get("OWL_A3D_THREADS", "")
    if threads.isdecimal() and int(threads) > 0 and hasattr(common, "blender_cmd"):
        original = common.blender_cmd

        def blender_cmd(args):
            prefix = ["-t", threads]
            surface = environ.get("OWL_A3D_SURFACE")
            if surface and args and args[0] in ("--python", "-P"):
                prefix.extend(["--python", surface])
            return original([*prefix, *args])

        common.blender_cmd = blender_cmd
        environ["OMP_NUM_THREADS"] = threads
        environ["OPENBLAS_NUM_THREADS"] = "1"
    return []


def scene_path_marks(home, data):
    """只匹配完整路径前缀。单独的用户名可能正好是 Blender 结构名或文件名。"""
    marks = [b"//..\\", b"//../", b"C:\\Users\\", b"C:/Users/"]
    for path in (home, data, os.path.dirname(data), os.path.expanduser("~")):
        path = os.path.abspath(path)
        if path != os.path.dirname(path):
            marks.extend(s.encode("utf-8") for s in (path, path.replace("\\", "/")))
    return list(dict.fromkeys(marks))


def preview_signatures(sig, argv):
    """旧组件的逐帧签名只包含场景，预览时增加分辨率和采样数。原始场景缓存保持不变。"""
    def option(name, default):
        return argv[argv.index(name) + 1] if name in argv else default

    quality = "%s/%s/" % (option("--scale", "50"), option("--spp", "8"))
    original = sig.data

    def data(film, sigid):
        entry = original(film, sigid)
        if not entry or "fh" not in entry:
            return entry
        return {**entry, "fh": [quality + str(key) for key in entry["fh"]]}

    sig.data = data


def main(argv):
    home = (os.environ.get("OWL_A3D_HOME") or "").strip()
    data = (os.environ.get("OWL_A3D_DATA") or "").strip()
    if not home or not os.path.isfile(os.path.join(home, "app", "jsfilm.py")):
        return _fail("没找到随包的三维动画程序。")
    if not data or not os.path.isabs(data):
        return _fail("没给三维动画的工作目录。")
    os.makedirs(data, exist_ok=True)
    sys.dont_write_bytecode = True
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.path.insert(0, os.path.join(home, "app"))
    sys.path.insert(0, (os.environ.get("OWL_A3D_PYLIB") or "").strip() or os.path.join(home, "runtime", "pylib"))
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    # 程序的两个模块不是装在任何解释器里的库：它们就在上面两行刚加进搜索路径的随包文件夹里（位置运行时才知道），
    # 所以按名字现场装载，而不是写成固定的导入——本文件除标准库外不依赖任何要安装的东西。
    common = importlib.import_module("jsf.common")
    missing = redirect(common, data, os.environ, os.path.abspath(__file__))
    if missing:
        return _fail("随包的三维动画程序和接入层对不上（程序里少了 %s），请重新同步程序。" % "、".join(missing))
    # Windows 上 NUL 有时会被识别为终端。后台任务不允许启动交互向导。
    sys.stdin = None
    if os.path.isfile(os.path.join(common.APP, "jsf", "strip.py")):
        strip = importlib.import_module("jsf.strip")
        strip.marks = lambda: scene_path_marks(home, data)
    if argv and argv[0] == "preview" and os.path.isfile(os.path.join(common.APP, "jsf", "sig.py")):
        preview_signatures(importlib.import_module("jsf.sig"), argv)
    driver = importlib.import_module("jsfilm")
    return int(driver.run_args(list(argv)) or 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
