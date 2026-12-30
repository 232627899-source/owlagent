"""打包时修正 pip 生成的 Windows 启动入口，保留原启动程序、Python 代码和包清单。"""

import argparse
import base64
import csv
import hashlib
import io
import os
from pathlib import Path
import sys
import tempfile
import zipfile


# 只处理随锁定依赖产生、能用 distlib 相对路径的命令。保留其余工具。
COMMANDS = {
    "numpy": {"f2py.exe", "numpy-config.exe"},
    "httpx": {"httpx.exe"},
    "pypdfium2": {"pypdfium2.exe"},
    "qrcode": {"qr.exe"},
}
RELATIVE = b"#!<launcher_dir>\\..\\python.exe"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    value = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=")
    return "sha256=" + value.decode("ascii")


def portable(data, template, name):
    require(data.startswith(template + b"#!"), f"{name} 与随包 pip 的启动模板不符")
    line, sep, payload = data[len(template):].partition(b"\n")
    require(sep and payload.startswith(b"PK\x03\x04"), f"{name} 的启动入口格式不符")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        require(archive.namelist() == ["__main__.py"] and archive.testzip() is None,
                f"{name} 入口脚本校验失败")
    if line.rstrip(b"\r") == RELATIVE:
        return data
    interpreter = line[2:].strip().strip(b'"').decode("utf-8")
    path = Path(interpreter)
    require(path.is_absolute() and path.name.lower() == "python.exe", f"{name} 的解释器参数不受支持")
    # distlib 用启动器自身的目录展开 <launcher_dir>，与工作目录和机器上的 PATH 无关。
    return template + RELATIVE + b"\r\n" + payload


def plan(root):
    require(root.is_absolute() and root.resolve(strict=True) == root, "运行时目录不能是链接")
    require(root.name == "python" and root.parent.name == "runtime", "只接受安装包内的 runtime/python")
    site = root / "Lib" / "site-packages"
    scripts = root / "Scripts"

    def read(path):
        require(path.resolve(strict=True) == path and path.is_relative_to(root) and path.is_file(),
                f"文件位置不符合预期：{path.name}")
        return path.read_bytes()

    template = read(site / "pip/_vendor/distlib/t64.exe")
    require(template.startswith(b"MZ") and "<launcher_dir>\\".encode("utf-16le") in template,
            "随包 pip 的启动模板不支持相对路径")
    changes = {}
    checked = set()
    for package, names in COMMANDS.items():
        records = list(site.glob(f"{package}-*.dist-info/RECORD"))
        if not records and not any((scripts / name).exists() for name in names):
            continue
        require(len(records) == 1, f"{package} 的安装记录缺少或重复")
        record = records[0]
        before = read(record)
        rows = list(csv.reader(io.StringIO(before.decode("utf-8"), newline="")))
        dirty = False
        for row in rows:
            if not row or not row[0].startswith("../../Scripts/"):
                continue
            name = row[0].removeprefix("../../Scripts/")
            if name not in names:
                continue
            require(name not in checked, f"{name} 重复登记")
            checked.add(name)
            exe = scripts / name
            data = read(exe)
            require(row[1:] == [digest(data), str(len(data))], f"{name} 大小或摘要与安装记录不符")
            new = portable(data, template, name)
            if data != new:
                changes[exe] = (data, new)
                row[1:] = [digest(new), str(len(new))]
                dirty = True
        if dirty:
            out = io.StringIO(newline="")
            csv.writer(out, lineterminator="\r\n" if b"\r\n" in before else "\n").writerows(rows)
            changes[record] = (before, out.getvalue().encode("utf-8"))
    required = set().union(*COMMANDS.values())
    require(checked == {name for name in required if (scripts / name).exists()}, "存在清单中未登记的 Python 命令入口")
    return checked, changes


def replace(path, expected, updated):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temporary = Path(f.name)
        f.write(updated)
    try:
        require(path.resolve(strict=True) == path and path.read_bytes() == expected, f"{path.name} 已被其他程序修改")
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("package", type=Path)
    args.add_argument("--apply", action="store_true")
    options = args.parse_args()
    root = options.package.absolute() / "runtime" / "python"
    require((root / "python.exe").samefile(sys.executable), "请使用当前安装包自带的 Python")
    checked, changes = plan(root)
    if not options.apply:
        require(not changes, "存在写死解释器位置的命令入口")
    saved = []
    try:
        for path, (old, new) in changes.items():
            replace(path, old, new)
            saved.append(path)
        again, remaining = plan(root)
        require(checked == again and not remaining, "修正后的启动入口未通过复核")
    except Exception:
        for path in reversed(saved):
            old, new = changes[path]
            replace(path, new, old)
        raise
    print(f"已核对 {len(checked)} 个 Python 命令入口，更新 {len(saved)} 份文件。")


if __name__ == "__main__":
    main()
