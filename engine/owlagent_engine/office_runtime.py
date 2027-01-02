"""LibreOffice 与 Poppler 的统一运行入口。

Windows 优先使用安装包内的 vendor，其次是显式环境变量和系统安装；macOS / Linux 的先后见 toolpaths。
所有外部进程都使用参数数组、独立工作目录，不经过 shell。
"""
from __future__ import annotations

import contextlib
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterator
from pathlib import Path

from . import filelock, procutil, toolpaths

APP_ROOT = Path(__file__).resolve().parents[2]
TOOLS = ("pdfinfo", "pdftotext", "pdftoppm")
_PAGE_RENDER_TIMEOUT = 180


class OfficeRuntimeError(RuntimeError):
    pass


def _exe(name: str) -> str:
    return name + (".exe" if os.name == "nt" else "")


def _existing(path: Path | str) -> str | None:
    try:
        p = Path(path)
        return str(p) if p.is_file() else None
    except (OSError, TypeError, ValueError):
        return None


def _windows_poppler_candidates(name: str) -> list[Path | str]:
    exe = _exe(name)
    out = [
        APP_ROOT / "vendor" / "poppler" / "Library" / "bin" / exe,
        APP_ROOT / "vendor" / "poppler" / "bin" / exe,
    ]
    configured = os.environ.get("OWLAGENT_POPPLER", "").strip()
    if configured:
        root = Path(configured)
        if root.suffix.lower() == ".exe" or root.is_file():
            out.append(root)
        else:
            out.extend((root / "Library" / "bin" / exe, root / "bin" / exe, root / exe))
    out.append(name)
    return out


def _windows_soffice_candidates() -> list[Path | str]:
    configured = os.environ.get("OWLAGENT_SOFFICE", "").strip()
    return [
        APP_ROOT / "vendor" / "libreoffice" / "program" / _exe("soffice"),
        *([configured] if configured else []),
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        "soffice", "libreoffice",
    ]


def _first(candidates, names) -> str | None:
    """逐个看候选；裸名（在 names 里的）到 PATH 里找。"""
    for candidate in candidates:
        found = shutil.which(str(candidate)) if candidate in names else _existing(candidate)
        if found:
            return found
    return None


def poppler_tool(name: str, *, required: bool = True) -> str | None:
    if name not in TOOLS:
        raise ValueError(f"不支持的 Poppler 工具：{name}")
    found = _first(_windows_poppler_candidates(name), TOOLS) if os.name == "nt" else toolpaths.find(name)
    if required and not found:
        hint = toolpaths.install_hint("office", "请打开「一键配置」安装「文档转换与预览」。")
        raise OfficeRuntimeError(f"找不到 Poppler 工具 {name}，{hint}")
    return found


def find_soffice(*, required: bool = False) -> str | None:
    found = _first(_windows_soffice_candidates(), ("soffice", "libreoffice")) if os.name == "nt" else toolpaths.find("soffice")
    if required and not found:
        hint = toolpaths.install_hint("office", "请打开「一键配置」安装「文档转换与预览」，或设置 OWLAGENT_SOFFICE。")
        raise OfficeRuntimeError(f"找不到 LibreOffice，{hint}")
    return found


def poppler_data_dir(tool: str) -> str:
    binary = Path(tool)
    for root in (binary.parent.parent.parent, binary.parent.parent):
        for relative in (Path("Library") / "share" / "poppler", Path("share") / "poppler"):
            candidate = root / relative
            if candidate.is_dir():
                return str(candidate)
    return ""


def _env(*tools: str) -> dict[str, str]:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["SAL_USE_VCLPLUGIN"] = "svp"
    paths = [str(Path(tool).parent) for tool in tools if tool]
    if os.name == "nt":
        import sys

        paths.append(str(Path(sys.base_prefix)))
        poppler_path = poppler_tool("pdfinfo", required=False)
        if poppler_path:
            paths.append(str(Path(poppler_path).parent))
    if paths:
        env["PATH"] = os.pathsep.join(paths + [env.get("PATH", "")])
    poppler = next((tool for tool in tools if Path(tool).stem in TOOLS), "")
    if poppler:
        data = poppler_data_dir(poppler)
        if data:
            env["POPPLER_DATADIR"] = data
    return env


@contextlib.contextmanager
def _tool_path(executable: str):
    """Windows 版 Poppler 从自身位置读取字符表，路径含中文时部分版本会读取失败。"""
    tool = Path(executable)
    base = APP_ROOT / "vendor" / "poppler"
    if os.name != "nt" or executable.isascii() or tool.stem not in TOOLS or not tool.is_relative_to(base):
        yield executable
        return
    # 仅为随包工具临时映射根目录，输入和输出路径不变。卷不支持目录联接时仍用原路径。
    with contextlib.ExitStack() as cleanup:
        try:
            import _winapi
            temporary = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="owl-pdf-")))
            if temporary.as_posix().isascii():
                alias = temporary / "tools"
                _winapi.CreateJunction(str(base), str(alias))
                cleanup.callback(alias.rmdir)
                executable = str(alias / tool.relative_to(base))
        except (AttributeError, ImportError, OSError):
            pass
        yield executable


def run_process(args: list[str], *, timeout: float = 90, cwd: Path | None = None) -> subprocess.CompletedProcess:
    if not args or not all(isinstance(arg, str) and arg for arg in args):
        raise OfficeRuntimeError("外部工具参数无效")
    try:
        # soffice 只是外壳，真正转换的是它起的子进程：超时要连它一起结束，否则它会一直占着配置目录。
        # 输出接到临时文件而不是管道——子进程攥着管道不放时，等管道关闭会让超时形同虚设。
        with _tool_path(args[0]) as executable, tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            proc = procutil.run([executable, *args[1:]], whole_tree=True, stdout=out, stderr=err,
                                cwd=str(cwd) if cwd else None, env=_env(executable), timeout=max(1, float(timeout)))
            out.seek(0)
            err.seek(0)
            proc = subprocess.CompletedProcess(proc.args, proc.returncode, out.read(), err.read())
    except subprocess.TimeoutExpired as exc:
        raise OfficeRuntimeError(f"{Path(args[0]).name} 执行超过 {int(timeout)} 秒") from exc
    except OSError as exc:
        raise OfficeRuntimeError(f"{Path(args[0]).name} 启动失败：{exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or b"").decode("utf-8", "replace").strip()[:600]
        raise OfficeRuntimeError(f"{Path(args[0]).name} 执行失败（退出码 {proc.returncode}）：{detail}")
    return proc


# 每个名额独享 LibreOffice 配置目录和跨进程文件锁。第一个名额仍兼容旧进程。
_CONVERT_LOCKS = tuple(threading.Lock() for _ in range(4))


def _conversion_slots() -> int:
    from . import media_budget

    slots = min(3, max(1, media_budget.cores() // 4))
    if slots > 1:
        # 每个转换按 4GB 总内存、1GB 空闲内存算；查不到的那一项不参与。
        for size, per_slot in ((media_budget._physical_memory(), 4 << 30), (media_budget._free_memory(), 1 << 30)):
            if size:
                slots = min(slots, max(1, size // per_slot))
    try:
        requested = int(os.environ.get("OWLAGENT_OFFICE_CONCURRENCY", ""))
    except ValueError:
        return slots
    return max(1, min(len(_CONVERT_LOCKS), requested))


@contextlib.contextmanager
def _try_profile(root, _resource, slots):
    # 沿用原来的锁名，与升级时仍在收尾的旧进程互斥。
    for index in range(slots):
        local = _CONVERT_LOCKS[index]
        if not local.acquire(blocking=False):
            continue
        suffix = f"-{index + 1}" if index else ""
        try:
            ticket = filelock.try_lock(root / f"convert{suffix}.lock")
            if ticket is None:
                continue
            with ticket:
                yield root / f"lo-profile{suffix}"
                return
        finally:
            local.release()
    yield None


@contextlib.contextmanager
def _conversion_permit():
    from . import media_budget

    root = Path(os.environ.get("OWLAGENT_APP_DATA") or (Path.home() / ".owlagent" / "app")) / "office-cache"
    # 在等待期间通知对话或创作台。空闲时无需加载工具注册表。
    def status(message):
        from . import tools
        tools._task_status(message)

    permit = media_budget.slot("office", _conversion_slots(), queue_dir=root, reserve=_try_profile,
                               status=media_budget._queue_status.get() or status, idle_timeout=600)
    try:
        with permit as profile:
            yield profile
    except media_budget.QueueTimeout as exc:
        raise OfficeRuntimeError("文档转换排队已连续 10 分钟没有进展，请检查转换服务后重试") from exc


def convert_to_pdf(source: Path, out_dir: Path, *, timeout: float = 120) -> Path:
    source = Path(source).resolve()
    out_dir = Path(out_dir).resolve()
    if source.suffix.lower() not in (".docx", ".pptx"):
        raise OfficeRuntimeError("LibreOffice 渲染目前只接受 .docx / .pptx")
    if not source.is_file():
        raise OfficeRuntimeError(f"要渲染的文件不存在：{source.name}")
    out_dir.mkdir(parents=True, exist_ok=True)
    soffice = find_soffice(required=True)
    result = out_dir / (source.stem + ".pdf")
    with _conversion_permit() as profile:
        # 只在进程正常退出但没有交付 PDF 时重试一次，两个转换共用同一个截止时间。
        deadline = time.monotonic() + max(1, timeout)
        for attempt in range(2):
            left = deadline - time.monotonic()
            if attempt and left < 1:
                break
            with tempfile.TemporaryDirectory(dir=out_dir, prefix="office-") as stage:
                current = profile if not attempt else Path(stage) / "fresh-profile"
                args = [
                    soffice, "--headless", "--norestore", "--nolockcheck", "--nodefault",
                    "--nologo", "--nofirststartwizard", f"-env:UserInstallation={current.as_uri()}",
                    "--convert-to", "pdf", "--outdir", stage, str(source),
                ]
                run_process(args, timeout=max(1, left), cwd=out_dir)
                candidate = Path(stage) / result.name
                if not candidate.is_file():
                    continue
                with candidate.open("rb") as pdf:
                    if pdf.read(5) != b"%PDF-":
                        continue
                    # 转换程序异常退出也可能留下带文件头的截断文档。只读尾部，避免大文件常驻内存。
                    pdf.seek(max(0, os.fstat(pdf.fileno()).st_size - 1024))
                    if not pdf.read().rstrip().endswith(b"%%EOF"):
                        continue
                os.replace(candidate, result)
                return result
    raise OfficeRuntimeError(f"LibreOffice 没有生成有效 PDF：{source.name}")


def _pdfium_if_missing(pdf: Path, tool_name: str):
    if poppler_tool(tool_name, required=False) is not None:
        return None
    try:
        import pypdfium2 as pdfium
    except ImportError:
        poppler_tool(tool_name)
        raise OfficeRuntimeError("无法加载项目内置的 pypdfium2 PDF 读取器")
    try:
        return pdfium.PdfDocument(str(pdf))
    except Exception as exc:
        raise OfficeRuntimeError(f"无法读取 PDF：{pdf.name}（{exc}）") from exc


def _close_pdfium(value) -> None:
    close = getattr(value, "close", None)
    if callable(close):
        close()


def pdf_info(pdf: Path) -> dict[str, object]:
    fallback = _pdfium_if_missing(pdf, "pdfinfo")
    if fallback is not None:
        with fallback:
            pages = len(fallback)
        if not pages:
            raise OfficeRuntimeError(f"pdfinfo 没有读出页数：{pdf.name}")
        return {"pages": pages}
    tool = poppler_tool("pdfinfo")
    proc = run_process([tool, str(pdf)], timeout=45)
    text = proc.stdout.decode("utf-8", "replace")
    values: dict[str, object] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        values[key.strip().lower().replace(" ", "_")] = value.strip()
    try:
        values["pages"] = int(values.get("pages", 0))
    except (TypeError, ValueError):
        values["pages"] = 0
    if not values["pages"]:
        raise OfficeRuntimeError(f"pdfinfo 没有读出页数：{pdf.name}")
    return values


def pdf_text_pages(pdf: Path) -> list[list[str]]:
    fallback = _pdfium_if_missing(pdf, "pdftotext")
    if fallback is not None:
        out = []
        with fallback:
            for index in range(len(fallback)):
                page = fallback.get_page(index)
                try:
                    textpage = page.get_textpage()
                    try:
                        text = textpage.get_text_range() or ""
                    finally:
                        _close_pdfium(textpage)
                finally:
                    _close_pdfium(page)
                out.append([line.strip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n") if line.strip()])
        return out
    tool = poppler_tool("pdftotext")
    proc = run_process([tool, "-layout", "-enc", "UTF-8", str(pdf), "-"], timeout=90)
    text = proc.stdout.decode("utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n")
    # Poppler 在每页后输出换页符。仅去掉最后一个终止符，以保留真实的空白页。
    pages = text.removesuffix("\f").split("\f")
    return [[line.strip() for line in page.split("\n") if line.strip()] for page in pages]


def pdf_page_images(pdf: Path, out_dir: Path, *, dpi: int = 120, timeout: float = _PAGE_RENDER_TIMEOUT) -> list[Path]:
    fallback = _pdfium_if_missing(pdf, "pdftoppm")
    if fallback is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        images = []
        with fallback:
            for index in range(len(fallback)):
                page = fallback.get_page(index)
                bitmap = None
                try:
                    bitmap = page.render(scale=max(36, min(240, int(dpi))) / 72)
                    image = bitmap.to_pil().copy()
                    target = out_dir / f"page-{index + 1}.png"
                    image.save(target)
                    images.append(target)
                finally:
                    _close_pdfium(bitmap)
                    _close_pdfium(page)
        if not images:
            raise OfficeRuntimeError(f"pdftoppm 没有渲染出页面图片：{pdf.name}")
        return images
    tool = poppler_tool("pdftoppm")
    out_dir.mkdir(parents=True, exist_ok=True)
    # 同目录的旧预览可能有不同页数和补零宽度。只收取本次渲染的页面。
    with tempfile.TemporaryDirectory(dir=out_dir) as tmp:
        prefix = Path(tmp) / "page"
        run_process([tool, "-png", "-r", str(max(36, min(240, int(dpi)))), str(pdf), str(prefix)], timeout=timeout)
        pages = [p for p in prefix.parent.glob("page-*.png") if p.stem[5:].isdigit()]
        images = [p.replace(out_dir / p.name) for p in sorted(pages, key=lambda p: int(p.stem[5:]))]
    if not images:
        raise OfficeRuntimeError(f"pdftoppm 没有渲染出页面图片：{pdf.name}")
    return images


def _ppm_batch_size(pdf: Path, out_dir: Path, pages: int, dpi: int) -> int:
    """按最大页面估算临时 RGB 图片占用。无法估算或空间紧张时仍用 PNG。"""
    tool = poppler_tool("pdfinfo", required=False)
    if not tool:
        return 0
    try:
        budget = min(32 << 20, shutil.disk_usage(out_dir).free // 4)
    except OSError:
        return 0
    # pdftoppm 默认渲染整张纸（MediaBox），裁剪框或首页大小不能代表所有页。
    try:
        result = run_process([tool, "-box", "-f", "1", "-l", str(pages), str(pdf)], timeout=45)
    except OfficeRuntimeError:
        # 旧版 pdfinfo 可能能读总页数，却不支持逐页纸张信息。保留原 PNG 逐页质检。
        return 0
    count = largest = 0
    for line in result.stdout.splitlines():
        if line.startswith(b"Pages:") and line.split() != [b"Pages:", str(pages).encode()]:
            return 0  # 纸张信息与原页数不符，改用整份渲染，仍须核对实际张数。
        if b"MediaBox:" not in line:
            continue
        count += 1
        fields = line.split()
        if len(fields) != 7 or fields[:3] != [b"Page", str(count).encode(), b"MediaBox:"]:
            return 0
        try:
            x0, y0, x1, y1 = map(float, fields[3:])
            width = math.ceil((x1 - x0) * dpi / 72)
            height = math.ceil((y1 - y0) * dpi / 72)
        except (ValueError, OverflowError):
            return 0
        if width < 1 or height < 1:
            return 0
        # pdfinfo 将坐标舍入到小数点后两位。两个方向都多留一个像素，另留出文件头。
        largest = max(largest, (width + 1) * (height + 1) * 3 + 128)
    return min(8, budget // largest) if count == pages and largest else 0


def pdf_page_batches(
    pdf: Path, out_dir: Path, pages: int, *, dpi: int, temporary: bool = False
) -> Iterator[tuple[int, list[Path]]]:
    """返回首张页的零基下标和按页码排列的图片。临时批次只在本次迭代内有效。"""
    deadline = time.monotonic() + _PAGE_RENDER_TIMEOUT

    def remaining(minimum: float = 1) -> float:
        left = deadline - time.monotonic()
        if left < minimum:  # run_process 至少分配 1 秒，不能为下一批重置整段时限。
            raise OfficeRuntimeError(f"pdftoppm 执行超过 {_PAGE_RENDER_TIMEOUT} 秒")
        return left

    dpi = max(36, min(240, int(dpi)))
    tool = poppler_tool("pdftoppm", required=False) if temporary and pages >= 8 else None
    batch = 0
    if tool:
        out_dir.mkdir(parents=True, exist_ok=True)
        batch = _ppm_batch_size(pdf, out_dir, pages, dpi)
    if not batch:
        images = pdf_page_images(pdf, out_dir, dpi=dpi, timeout=remaining() if tool else _PAGE_RENDER_TIMEOUT)
        if len(images) != pages:
            raise OfficeRuntimeError(f"PDF 共 {pages} 页，但只渲染出 {len(images)} 张页面图片")
        yield 0, images
        return

    from PIL import Image

    # 同一个 Poppler、相同分辨率和颜色，直接使用无损 PPM，省去临时 PNG 压缩。
    for first in range(1, pages + 1, batch):
        last = min(first + batch - 1, pages)
        with tempfile.TemporaryDirectory(dir=out_dir) as tmp:
            prefix = Path(tmp) / "page"
            run_process([tool, "-f", str(first), "-l", str(last), "-r", str(dpi), str(pdf), str(prefix)],
                        timeout=remaining())
            numbered = sorted((int(p.stem[5:]) if p.stem[5:].isdecimal() else -1, p)
                              for p in prefix.parent.glob("page-*.ppm"))
            if [n for n, _ in numbered] != list(range(first, last + 1)):
                raise OfficeRuntimeError(f"PDF 第 {first} 至 {last} 页渲染结果缺页或页码不符")
            for number, path in numbered:
                # 即使本页能提取文字，也检查渲染是否完整，避免临时盘写满留下半张图片。
                try:
                    with Image.open(path) as image:
                        if image.format != "PPM" or image.mode != "RGB":
                            raise OfficeRuntimeError(f"PDF 第 {number} 页未生成 RGB 图片")
                        image.load()
                except OSError as exc:
                    raise OfficeRuntimeError(f"PDF 第 {number} 页图片读取失败：{exc}") from exc
            remaining(0)
            yield first - 1, [path for _, path in numbered]


def runtime_report() -> dict[str, object]:
    result: dict[str, object] = {"soffice": find_soffice(required=False), "poppler": {}}
    for name in TOOLS:
        result["poppler"][name] = poppler_tool(name, required=False)
    # macOS / Linux 不随包带 Poppler：没有它时读页数、取文字、出图由内置的 pypdfium2 承担，照样能用。
    try:
        import pypdfium2  # noqa: F401
        result["pdfium"] = True
    except ImportError:
        result["pdfium"] = False
    result["ready"] = bool(result["soffice"] and (all(result["poppler"].values()) or (os.name != "nt" and result["pdfium"])))
    return result
