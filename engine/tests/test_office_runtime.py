# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import office_runtime as office  # noqa: E402


def _alive(pid):
    if os.name == "nt":
        import subprocess
        listed = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, errors="replace").stdout
        return str(pid) in listed
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class TestOfficeRuntime(unittest.TestCase):
    def test_poppler_alias_only_for_own_tool_and_released_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "测试安装目录"
            tool = app / "vendor/poppler/Library/bin/pdftotext.exe"
            tool.parent.mkdir(parents=True)
            tool.write_bytes(b"test")
            with mock.patch.object(office, "APP_ROOT", app):
                other = str(app / "external/pdftotext.exe")
                with office._tool_path(other) as path:
                    self.assertEqual(path, other)
                with self.assertRaises(TimeoutError):
                    with office._tool_path(str(tool)) as path:
                        alias = Path(path)
                        self.assertTrue(alias.samefile(tool))
                        if os.name == "nt" and tmp.isascii() and alias != tool:
                            self.assertTrue(path.isascii())
                        raise TimeoutError()
                if alias != tool:
                    self.assertFalse(alias.exists())
                self.assertEqual(tool.read_bytes(), b"test")

    def test_poppler_without_junction_permission_uses_original_path(self):
        tool = office.APP_ROOT / "vendor/poppler/中文/bin/pdfinfo.exe"
        with mock.patch.object(office.tempfile, "TemporaryDirectory", side_effect=PermissionError):
            with office._tool_path(str(tool)) as path:
                self.assertEqual(path, str(tool))

    def test_unknown_poppler_tool_is_rejected(self):
        with self.assertRaises(ValueError):
            office.poppler_tool("not-a-tool")

    def test_missing_tool_checks_path_once(self):
        if os.name == "nt":
            with mock.patch.object(office, "_existing", return_value=None), mock.patch.object(
                office.shutil, "which", return_value=None
            ) as lookup:
                self.assertIsNone(office.poppler_tool("pdfinfo", required=False))
                lookup.assert_called_once_with("pdfinfo")

        # Unix 遍历 PATH。Windows 也用本机目录和分隔符直接核对这一查找器。
        paths = office.toolpaths
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            folder = root / "本地 {exe}"
            folder.mkdir()
            app = folder / "pdfinfo"
            env = {"OWLAGENT_COMPONENTS_DIR": str(root / "components"), "OWLAGENT_POPPLER": "",
                   "PATH": os.pathsep.join([str(folder), "", "relative", str(folder)])}
            spec = {**paths.SPEC, "binDirs": {}}

            def find():
                if os.name == "nt":
                    return paths.find("pdfinfo")
                return office.poppler_tool("pdfinfo", required=False)

            with mock.patch.dict(os.environ, env), mock.patch.object(paths, "APP_ROOT", root / "app"), \
                    mock.patch.object(paths, "SPEC", spec), mock.patch.object(paths, "runnable", wraps=paths.runnable) as check:
                self.assertIsNone(find())
                self.assertEqual(check.call_args_list.count(mock.call(str(app))), 1)
                other = root / "本地 pdfinfo" / "pdfinfo"
                other.parent.mkdir()
                other.write_bytes(b"")
                other.chmod(0o755)
                self.assertIsNone(find())
                app.write_bytes(b"")
                app.chmod(0o755)
                self.assertEqual(find(), str(app))
                if os.name != "nt":
                    app.chmod(0o644)
                    self.assertIsNone(find())
                    literal = root / "应用*"
                    (root / "应用旧版").mkdir()
                    (root / "应用旧版" / "pdfinfo").hardlink_to(other)
                    os.environ["PATH"] = str(literal)
                    self.assertIsNone(find())

    def test_convert_reuses_owned_profile_with_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "a.docx"
            source.write_bytes(b"docx")
            profiles = []

            def fake_run(args, **_kwargs):
                profiles.append(next(arg for arg in args if arg.startswith("-env:UserInstallation=")))
                (Path(args[args.index("--outdir") + 1]) / "a.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")

            with mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": tmp}), mock.patch.object(
                office, "find_soffice", return_value="C:/fake/soffice.exe"
            ), mock.patch.object(office, "run_process", side_effect=fake_run):
                first = office.convert_to_pdf(source, tmp)
                second = office.convert_to_pdf(source, tmp)
            self.assertEqual(first, second)
            self.assertEqual(len(profiles), 2)
            self.assertEqual(profiles[0], profiles[1])
            self.assertTrue((Path(tmp) / "office-cache" / "convert.lock").is_file())

    def test_parallel_profiles_distinct_and_released_after_error(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
            "OWLAGENT_APP_DATA": tmp, "OWLAGENT_OFFICE_CONCURRENCY": "2"
        }):
            with office._conversion_permit() as first:
                with self.assertRaisesRegex(RuntimeError, "failed"):
                    with office._conversion_permit() as second:
                        self.assertNotEqual(first, second)
                        raise RuntimeError("failed")
                with office._conversion_permit() as again:
                    self.assertEqual(second, again)

    def test_conversion_failure_cannot_return_previous_pdf(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": tmp}):
            source = Path(tmp) / "a.docx"
            old = source.with_suffix(".pdf")
            source.write_bytes(b"new")
            old.write_bytes(b"%PDF-old")
            with mock.patch.object(office, "find_soffice", return_value="soffice"), mock.patch.object(office, "run_process"):
                with self.assertRaises(office.OfficeRuntimeError):
                    office.convert_to_pdf(source, tmp)
            self.assertEqual(old.read_bytes(), b"%PDF-old")

    def test_truncated_output_cannot_replace_a_valid_preview(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": tmp}):
            source = Path(tmp) / "演示.pptx"
            source.write_bytes(b"active")
            target = source.with_suffix(".pdf")
            target.write_bytes(b"%PDF-1.6\nprevious\n%%EOF")

            def partial(args, **options):
                base = Path(args[args.index("--outdir") + 1])
                (base / target.name).write_bytes(b"%PDF-1.7\ntruncated")

            with mock.patch.object(office, "find_soffice", return_value="soffice"), mock.patch.object(
                office, "run_process", side_effect=partial
            ) as run:
                with self.assertRaisesRegex(office.OfficeRuntimeError, "没有生成有效 PDF"):
                    office.convert_to_pdf(source, tmp)
                self.assertEqual(run.call_count, 2)
            self.assertEqual(target.read_bytes(), b"%PDF-1.6\nprevious\n%%EOF")

    def test_missing_output_retries_once_with_clean_profile_and_remaining_budget(self):
        import time
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"OWLAGENT_APP_DATA": tmp}):
            source = Path(tmp) / "验收清单.docx"
            source.write_bytes(b"new")
            attempts = []

            def fake_run(args, **options):
                base = Path(args[args.index("--outdir") + 1])
                profile = next(v for v in args if v.startswith("-env:UserInstallation="))
                attempts.append((base, profile, options["timeout"]))
                if len(attempts) == 1:
                    time.sleep(.025)
                    return
                (base / "验收清单.pdf").write_bytes(b"%PDF-1.7\n%%EOF")

            with mock.patch.object(office, "find_soffice", return_value="soffice"), mock.patch.object(
                office, "run_process", side_effect=fake_run
            ):
                output = office.convert_to_pdf(source, tmp, timeout=15)
            self.assertEqual(output.read_bytes(), b"%PDF-1.7\n%%EOF")
            self.assertEqual(len(attempts), 2)
            self.assertNotEqual(attempts[0][0], attempts[1][0])
            self.assertNotEqual(attempts[0][1], attempts[1][1])
            self.assertLess(attempts[1][2], attempts[0][2])
            self.assertFalse(any(x[0].exists() for x in attempts))

    def test_conversion_queue_keeps_position_past_ninety_seconds_and_cleans_up(self):
        from owlagent_engine import media_budget
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
            "OWLAGENT_APP_DATA": tmp, "OWLAGENT_OFFICE_CONCURRENCY": "1"
        }):
            events, clock = [], [0]
            root = Path(tmp) / "office-cache"
            root.mkdir()
            lock = office.filelock.try_lock(root / "convert.lock")
            self.addCleanup(lock.close)

            def advance(_delay):
                clock[0] += 45
                if clock[0] >= 135:
                    lock.close()

            with media_budget.report_queue(events.append), mock.patch.object(
                media_budget.time, "sleep", side_effect=advance
            ), mock.patch.object(media_budget.time, "monotonic", side_effect=lambda: clock[0]):
                with office._conversion_permit() as profile:
                    self.assertEqual(profile.name, "lo-profile")
                    self.assertFalse(list(root.glob("*.wait")))
            self.assertGreaterEqual(clock[0], 135)
            self.assertIn("已等待 90 秒", " ".join(events))
            self.assertIn("排队结束", events[-1])

    def test_moving_queue_keeps_order_past_ten_minutes_but_jitter_cannot_extend_it(self):
        from owlagent_engine import media_budget

        for positions, advance, expected in [([3, 2, 1, 0], 350, 1050), ([2, 3, 2, 3], 200, 600)]:
            elapsed = 0
            messages = []

            def next_poll(_):
                nonlocal elapsed
                elapsed += advance

            with self.subTest(positions=positions), tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
                "OWLAGENT_APP_DATA": tmp, "OWLAGENT_OFFICE_CONCURRENCY": "1"
            }), mock.patch.object(media_budget, "_ahead", side_effect=positions), mock.patch.object(
                media_budget.time, "monotonic", side_effect=lambda: elapsed
            ), mock.patch.object(media_budget.time, "sleep", side_effect=next_poll):
                token = media_budget._queue_status.set(messages.append)
                try:
                    if positions[-1] == 0:
                        with office._conversion_permit() as profile:
                            self.assertTrue(profile)
                    else:
                        with self.assertRaisesRegex(office.OfficeRuntimeError, "10 分钟没有进展"):
                            with office._conversion_permit():
                                self.fail("队列反复抖动不能延长等待")
                finally:
                    media_budget._queue_status.reset(token)
                self.assertEqual(elapsed, expected)
                self.assertGreater(len(messages), 1)
                self.assertFalse(list((Path(tmp) / "office-cache").glob("*.wait")))

    def test_expired_queue_does_not_launch_or_leave_a_waiter(self):
        from owlagent_engine import media_budget
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
            "OWLAGENT_APP_DATA": tmp, "OWLAGENT_OFFICE_CONCURRENCY": "1"
        }):
            with office._conversion_permit(), mock.patch.object(
                media_budget.time, "monotonic", side_effect=[10, 611]
            ):
                with self.assertRaisesRegex(office.OfficeRuntimeError, "排队"):
                    with office._conversion_permit():
                        self.fail("已超时的任务不得启动")
            self.assertFalse(list((Path(tmp) / "office-cache").glob("*.wait")))
            with office._conversion_permit() as profile:
                self.assertEqual(profile.name, "lo-profile")

    def test_pdf_info_and_text_pages(self):
        with mock.patch.object(office, "poppler_tool", return_value="pdfinfo"), mock.patch.object(
            office, "run_process", return_value=mock.Mock(stdout=b"Title: Demo\nPages:  3\nPage size: 595 x 842 pts\n")
        ):
            self.assertEqual(office.pdf_info(Path("a.pdf"))["pages"], 3)
        with mock.patch.object(office, "poppler_tool", return_value="pdftotext"), mock.patch.object(
            office, "run_process", return_value=mock.Mock(stdout="第一章\n正文\f\f第二章\n".encode("utf-8"))
        ):
            self.assertEqual(office.pdf_text_pages(Path("a.pdf")), [["第一章", "正文"], [], ["第二章"]])

    def test_poppler_page_terminator_keeps_real_blank_pages(self):
        for data, expected in (
            (b"A\r\n\fB\r\n\f", [["A"], ["B"]]),
            (b"A\f\fB\f", [["A"], [], ["B"]]),
            (b"A\f\f", [["A"], []]),
            (b"\f", [[]]),
            (b"\f\f", [[], []]),
            (b"A\fB", [["A"], ["B"]]),
        ):
            with self.subTest(data=data), mock.patch.object(office, "poppler_tool", return_value="pdftotext"), mock.patch.object(
                office, "run_process", return_value=mock.Mock(stdout=data)
            ):
                self.assertEqual(office.pdf_text_pages(Path("a.pdf")), expected)

    def test_ppm_batch_uses_full_paper_of_every_page_and_free_space(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(office, "poppler_tool", return_value="pdfinfo"), \
                mock.patch.object(office.shutil, "disk_usage") as usage, mock.patch.object(office, "run_process") as run:
            root = Path(tmp)
            usage.return_value.free = 1 << 30
            a4 = b"".join(f"Page  {i} MediaBox: 0 0 595.28 841.89\n".encode() for i in range(1, 9))

            def size(boxes):
                run.return_value.stdout = boxes
                return office._ppm_batch_size(root / "a.pdf", root, 8, 110)

            self.assertEqual(size(a4), 8)
            self.assertIn("-box", run.call_args.args[0])
            a3 = a4.rsplit(b"595.28", 1)[0] + b"842 1191\n"
            self.assertEqual(size(a3), 4)
            self.assertEqual(size(b"Pages: 9\n" + a4), 0)
            self.assertEqual(size(a4 + b"Page  9 MediaBox: 0 0 595 842\n"), 0)
            self.assertEqual(size(a4.replace(b"Page  7", b"Page  6")), 0)
            self.assertEqual(size(a4.replace(b"595.28", b"nan")), 0)
            self.assertEqual(size(a4.replace(b"595.28", b"12000")), 0)
            usage.return_value.free = 32 << 20
            self.assertEqual(size(a4), 2)
            usage.return_value.free = 1 << 20
            self.assertEqual(size(a4), 0)
            usage.return_value.free = 1 << 30
            run.side_effect = office.OfficeRuntimeError("不支持 -box")
            self.assertEqual(size(a4), 0, "只缺纸张信息仍可按原有 PNG 路径逐页渲染")

    def test_page_batch_failure_stops_and_cleans_up_with_a_single_deadline(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(office, "poppler_tool", return_value="pdftoppm"), \
                mock.patch.object(office, "_ppm_batch_size", return_value=8), mock.patch.object(office, "time") as clock:
            root = Path(tmp)
            for failure, message in (("timeout", "超过 180 秒"), ("misnumbered", "页码不符"),
                                     ("cut", "第 9 页图片读取失败"), ("gray", "RGB"), ("failed", "渲染失败")):
                timeouts = []
                clock.monotonic.return_value = 0

                def render(args, *, timeout):
                    timeouts.append(timeout)
                    clock.monotonic.return_value += 100
                    first, last = int(args[args.index("-f") + 1]), int(args[args.index("-l") + 1])
                    for page in range(first, last + 1):
                        index = 99 if failure == "misnumbered" and page == 9 else page
                        target = Path(f"{args[-1]}-{index:02d}.ppm")
                        target.write_bytes(b"P6\n1 1\n255\n" + (b"" if failure == "cut" and page == 9 else b"RGB"))
                        if failure == "gray" and page == 9:
                            target.write_bytes(b"P5\n1 1\n255\nX")
                        if failure == "failed" and page == 9:
                            raise office.OfficeRuntimeError("渲染失败")

                with self.subTest(failure=failure), mock.patch.object(office, "run_process", side_effect=render):
                    with self.assertRaisesRegex(office.OfficeRuntimeError, message):
                        list(office.pdf_page_batches(root / "a.pdf", root, 17, dpi=110, temporary=True))
                    self.assertEqual(timeouts, [180, 80])
                    self.assertEqual(list(root.iterdir()), [])

    def test_png_export_short_documents_and_missing_poppler_keep_original_path(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(office, "pdf_page_images") as render, \
                mock.patch.object(office, "_ppm_batch_size", return_value=0) as plan:
            root = Path(tmp)
            for count, temporary, tool in ((9, False, "pdftoppm"), (7, True, "pdftoppm"), (10, True, None),
                                           (8, True, "pdftoppm")):
                with self.subTest(count=count), mock.patch.object(office, "poppler_tool", return_value=tool):
                    render.return_value = [root / f"{page}.png" for page in range(count)]
                    result = list(office.pdf_page_batches(root / "a.pdf", root, count, dpi=110, temporary=temporary))
                    self.assertEqual(result, [(0, render.return_value)])
            plan.assert_called_once()
            self.assertEqual(render.call_count, 4)
            with self.assertRaisesRegex(office.OfficeRuntimeError, "共 9 页"):
                list(office.pdf_page_batches(root / "a.pdf", root, 9, dpi=110))

    def test_pdfium_fallback_reads_real_pages_text_and_images(self):
        from reportlab.pdfgen import canvas
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "two-pages.pdf"
            writer = canvas.Canvas(str(source))
            writer.drawString(72, 760, "Chapter One")
            writer.showPage()
            writer.drawString(72, 760, "Chapter Two")
            writer.showPage()
            writer.save()
            with mock.patch.object(office, "poppler_tool", return_value=None):
                self.assertEqual(office.pdf_info(source)["pages"], 2)
                self.assertEqual(office.pdf_text_pages(source), [["Chapter One"], ["Chapter Two"]])
                images = office.pdf_page_images(source, Path(tmp) / "pages", dpi=90)
                self.assertEqual([item.name for item in images], ["page-1.png", "page-2.png"])
                for item in images:
                    with Image.open(item) as image:
                        self.assertGreater(image.width, 0)
                        self.assertGreater(image.height, 0)

    def test_missing_runtime_is_not_ready(self):
        with mock.patch.object(office, "find_soffice", return_value=None), mock.patch.object(office, "poppler_tool", return_value=None):
            report = office.runtime_report()
            self.assertFalse(report["ready"])
        with mock.patch.object(office, "find_soffice", return_value="soffice"), mock.patch.object(office, "poppler_tool", return_value=None):
            report = office.runtime_report()
            self.assertTrue(report["pdfium"])
            self.assertEqual(report["ready"], os.name != "nt", "Windows 随包带 Poppler，缺了就是没装全；别的系统由内置读取器顶上")

    def test_external_process_uses_shared_hidden_window_flags(self):
        import subprocess
        from owlagent_engine import procutil

        child = mock.Mock()
        child.wait.return_value = 0
        with mock.patch.object(procutil, "CREATE_NO_WINDOW", 0x08000000), mock.patch.object(
            subprocess, "Popen", return_value=child
        ) as popen:
            self.assertEqual(office.run_process(["pdfinfo"], timeout=7).returncode, 0)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x08000000)
        self.assertEqual(popen.call_args.kwargs["stdin"], subprocess.DEVNULL, "引擎的标准输入是后端发请求的通道，外部程序不能去读")
        child.wait.assert_called_once_with(timeout=7)

    def test_timeout_also_ends_the_real_worker_behind_the_launcher(self):
        """soffice 只是外壳，真正转换的是它起的子进程：超时要在时限内返回、把子进程一起收掉，下一次照常能用。"""
        import time

        with tempfile.TemporaryDirectory() as tmp:
            mark = Path(tmp) / "worker.pid"
            worker = "import os,sys,time;open(sys.argv[1],'w').write(str(os.getpid()));time.sleep(60)"
            launcher = "import subprocess,sys;subprocess.run([sys.executable,'-c',%r,sys.argv[1]])" % worker
            started = time.monotonic()
            with self.assertRaisesRegex(office.OfficeRuntimeError, "执行超过 3 秒"):
                office.run_process([sys.executable, "-c", launcher, str(mark)], timeout=3)
            self.assertLess(time.monotonic() - started, 20)
            pid = int(mark.read_text())
            deadline = time.monotonic() + 10
            while _alive(pid) and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertFalse(_alive(pid), "超时后真正干活的进程还在，会一直占着转换用的配置目录")
            self.assertEqual(office.run_process([sys.executable, "-c", "print('ok')"]).stdout.strip(), b"ok")

    def test_conversion_slots_follow_memory_on_every_platform(self):
        from owlagent_engine import media_budget

        gb = 1 << 30
        for total, free, expected in ((64 * gb, 32 * gb, 3), (8 * gb, 6 * gb, 2), (4 * gb, 3 * gb, 1), (64 * gb, gb, 1), (0, 0, 3)):
            with self.subTest(total=total, free=free), mock.patch.object(media_budget, "cores", return_value=16), \
                    mock.patch.object(media_budget, "_physical_memory", return_value=total), \
                    mock.patch.object(media_budget, "_free_memory", return_value=free), mock.patch.dict(os.environ):
                os.environ.pop("OWLAGENT_OFFICE_CONCURRENCY", None)
                self.assertEqual(office._conversion_slots(), expected)

    def test_office_child_path_contains_packaged_crt_directories(self):
        import sys

        if os.name != "nt":  # 这边只把程序自己的目录放到最前，用户原来的 PATH 一项不少
            before = os.environ.get("PATH", "")
            self.assertEqual(office._env("/opt/fake office/program/soffice")["PATH"], "/opt/fake office/program:" + before)
            return
        with mock.patch.object(office, "poppler_tool", return_value="C:/fake/poppler/pdfinfo.exe"):
            env = office._env("C:/fake/libreoffice/soffice.exe")
        paths = env["PATH"].split(os.pathsep)
        self.assertEqual(paths[:3], [str(Path("C:/fake/libreoffice")), str(Path(sys.base_prefix)), str(Path("C:/fake/poppler"))])


if __name__ == "__main__":
    unittest.main()
