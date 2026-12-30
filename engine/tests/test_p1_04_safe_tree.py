# -*- coding: utf-8 -*-
"""P1-04：递归读取的真实路径、起始根包含与确定遍历序动态门禁。"""
import os
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import batchextract, fileread, fsafety, tools
from tests.fixtures.path_links import junction, native_symlink


class _TreeCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owl-p104-tree-"))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.root = self.tmp / "start"
        self.outside = self.tmp / "outside"
        self.root.mkdir()
        self.outside.mkdir()
        (self.root / "plain.txt").write_text("PLAIN_TREE_OK", encoding="utf-8")
        (self.outside / "outside.txt").write_text("OUTSIDE_TREE_LEAK", encoding="utf-8")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp / "workspace")
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "appdata")
        tools._FOLDER_READ_CURSOR.clear()
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()

    def tearDown(self):
        tools._FOLDER_READ_CURSOR.clear()
        tools._READ_SERVED.clear()
        tools._SEARCH_SERVED.clear()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def _link(self, name, target, kind="junction"):
        link = self.root / name
        link.parent.mkdir(parents=True, exist_ok=True)
        if kind == "junction":
            return junction(self, link, target)
        self.assertEqual(kind, "symlink")
        if native_symlink(self, link, target):
            return link
        if target.is_dir():
            return junction(self, link, target)
        # 非特权 Windows 只能重定向父目录，末级仍是文件。核对文件身份和完整路径。
        parent = junction(self, link.with_name(name + ".via"), target.parent)
        alias = parent / target.name
        self.assertFalse(alias.is_symlink())
        self.assertTrue(alias.samefile(target))
        self.assertEqual(alias.resolve(strict=True), target.resolve(strict=True))
        return alias

    def _batch(self):
        events = []
        batchextract.walk_and_extract(self.root, on_event=events.append)
        text = "\n".join(e.get("text", "") for e in events if e.get("type") == "batch")
        done = next(e for e in events if e.get("type") == "done")
        return text, done

    def _assert_external_dir_blocked(self, kind):
        self._link("a_escape", self.outside, kind)
        for peek in (False, True):
            tools._FOLDER_READ_CURSOR.clear()
            out = tools.tool_read_folder({"path": str(self.root), "peek": peek})
            self.assertIn("PLAIN_TREE_OK", out)
            self.assertNotIn("OUTSIDE_TREE_LEAK", out)
            self.assertIn("根外", out)
        tools._SEARCH_SERVED.clear()
        found = tools.tool_search_files({"path": str(self.root), "query": "TREE_"})
        self.assertIn("PLAIN_TREE_OK", found)
        self.assertNotIn("OUTSIDE_TREE_LEAK", found)
        self.assertIn("根外", found)
        text, done = self._batch()
        self.assertIn("PLAIN_TREE_OK", text)
        self.assertNotIn("OUTSIDE_TREE_LEAK", text)
        self.assertTrue(any("根外" in reason for reason in done["skip_reasons"]), done)


class TestSafeTreePlainAndEscapes(_TreeCase):
    def test_plain_files_still_work_without_link_privileges(self):
        self.assertIn("PLAIN_TREE_OK", tools.tool_read_folder({"path": str(self.root)}))
        self.assertIn("PLAIN_TREE_OK", tools.tool_read_folder({"path": str(self.root), "peek": True}))
        self.assertIn("PLAIN_TREE_OK", tools.tool_search_files({"path": str(self.root), "query": "PLAIN_TREE_OK"}))
        text, done = self._batch()
        self.assertIn("PLAIN_TREE_OK", text)
        self.assertEqual(done["extracted"], 1)

    def test_outside_junction_is_skipped_by_all_tree_readers(self):
        self._assert_external_dir_blocked("junction")

    def test_outside_directory_symlink_is_skipped_by_all_tree_readers(self):
        self._assert_external_dir_blocked("symlink")

    def test_outside_file_symlink_is_skipped_and_counted(self):
        target = self.outside / "outside.txt"
        link = self._link("a_file_escape.txt", target, "symlink")
        # 父目录在遍历时已被拒绝，也单独核对文件层的真实路径和跳过原因。
        entry = fsafety._tree_file(link, self.root)
        self.assertEqual(entry.real_path, target.resolve(strict=True))
        self.assertEqual(entry.skip_reason, fsafety.OUTSIDE_ROOT_SKIP_REASON)
        out = tools.tool_read_folder({"path": str(self.root)})
        self.assertIn("PLAIN_TREE_OK", out)
        self.assertNotIn("OUTSIDE_TREE_LEAK", out)
        self.assertIn("根外", out)
        found = tools.tool_search_files({"path": str(self.root), "query": "TREE_"})
        self.assertNotIn("OUTSIDE_TREE_LEAK", found)
        self.assertIn("根外", found)
        text, done = self._batch()
        self.assertNotIn("OUTSIDE_TREE_LEAK", text)
        self.assertTrue(any("根外" in reason for reason in done["skip_reasons"]), done)

    def test_inner_junction_is_read_from_real_directory(self):
        target = self.root / "node_modules" / "z_actual"
        target.mkdir(parents=True)
        (target / "inner.txt").write_text("INNER_JUNCTION_OK", encoding="utf-8")
        link = self._link("a_inner", target, "junction")
        real_scandir = os.scandir
        seen = []

        def spy(path):
            seen.append(os.fspath(path))
            return real_scandir(path)

        with mock.patch("os.scandir", side_effect=spy):
            out = tools.tool_read_folder({"path": str(self.root)})
        self.assertIn("INNER_JUNCTION_OK", out)
        self.assertEqual(out.count("INNER_JUNCTION_OK"), 1)
        self.assertIn(str(target.resolve()), seen)
        self.assertNotIn(str(link), seen)

    def test_inner_file_symlink_is_opened_from_real_path(self):
        target = self.root / "node_modules" / "real.txt"
        target.parent.mkdir(parents=True)
        target.write_text("INNER_FILE_LINK_OK", encoding="utf-8")
        link = self._link("alias.txt", target, "symlink")
        entry = fsafety._tree_file(link, self.root)
        self.assertFalse(entry.skip_reason)
        self.assertEqual(entry.real_path, target.resolve(strict=True))
        original = batchextract._extract_one
        seen = []

        def spy(path, limit):
            seen.append(Path(path))
            return original(path, limit)

        with mock.patch.object(batchextract, "_extract_one", side_effect=spy):
            out = tools.tool_read_folder({"path": str(self.root)})
        self.assertIn("INNER_FILE_LINK_OK", out)
        self.assertIn(target.resolve(), seen)
        self.assertNotIn(link, seen)

    def test_raw_and_real_sensitive_names_are_both_rejected(self):
        normal = self.root / "node_modules" / "normal.txt"
        secret = self.root / "node_modules" / ".env"
        normal.parent.mkdir(parents=True, exist_ok=True)
        normal.write_text("ordinary", encoding="utf-8")
        secret.write_text("FAKE_TEST_SECRET", encoding="utf-8")
        raw_sensitive = self.root / ".env"
        real_sensitive = self.root / "ordinary-name.txt"
        if native_symlink(self, raw_sensitive, normal):
            self.assertTrue(native_symlink(self, real_sensitive, secret))
        else:
            # 硬链接共享文件身份，realpath 保留各自的末级文件名，不能替代文件符号链接。
            raw_sensitive.hardlink_to(normal)
            self.assertTrue(raw_sensitive.samefile(normal))
            self.assertFalse(raw_sensitive.is_symlink())
            self.assertNotEqual(raw_sensitive.resolve(strict=True), normal.resolve(strict=True))
            self.assertEqual(fsafety.resolve_for_read(str(normal)), normal.resolve(strict=True))
            with self.assertRaises(fsafety.SafetyError):
                fsafety.resolve_for_read(str(raw_sensitive))

            # 两条真实目录联接分别只在原路径、只在解析后的路径中含敏感组件。
            sensitive_dir = normal.parent / ".ssh"
            sensitive_dir.mkdir()
            hidden = sensitive_dir / real_sensitive.name
            hidden.hardlink_to(secret)
            raw_sensitive = junction(self, self.root / ".ssh", normal.parent) / normal.name
            real_sensitive = junction(self, self.root / "ordinary", sensitive_dir) / hidden.name
            self.assertTrue(raw_sensitive.samefile(normal))
            self.assertTrue(real_sensitive.samefile(secret))
        self.assertTrue(fsafety.is_sensitive(raw_sensitive))
        self.assertFalse(fsafety.is_sensitive(raw_sensitive.resolve(strict=True)))
        self.assertFalse(fsafety.is_sensitive(real_sensitive))
        self.assertTrue(fsafety.is_sensitive(real_sensitive.resolve(strict=True)))
        for path in (raw_sensitive, real_sensitive):
            with self.subTest(path=path.name), self.assertRaises(fsafety.SafetyError):
                fsafety.resolve_for_read(str(path))

    def test_cycle_uses_real_directory_key_and_deterministic_order(self):
        self._link("a_cycle", self.root, "junction")
        skips = []
        entries = list(fsafety.walk_for_read(self.root, skip_dirs={"node_modules"}, on_skip=skips.append))
        self.assertEqual([e.path.name for e in entries], [self.root.name])
        self.assertEqual([f.path.name for f in entries[0].files], ["plain.txt"])
        self.assertTrue(any("循环" in s["reason"] for s in skips), skips)


class TestSafeTreeFormatsAndResume(_TreeCase):
    def test_office_extract_never_sees_outside_and_gets_real_inner_path(self):
        inner = self.root / "node_modules" / "office_real"
        inner.mkdir(parents=True)
        (inner / "real.docx").write_bytes(b"fake-docx")
        (self.root / "plain.docx").write_bytes(b"fake-docx")
        (self.outside / "outside.docx").write_bytes(b"fake-docx")
        self._link("a_inner_office", inner, "junction")
        self._link("a_outside_office", self.outside, "junction")
        seen = []

        def fake_extract(path, _limit):
            path = Path(path)
            seen.append(path)
            outside = self.outside == path or self.outside in path.parents
            return ("OUTSIDE_OFFICE_LEAK" if outside else "OFFICE_REAL_PATH_OK"), ""

        with mock.patch.object(batchextract, "_extract_one", side_effect=fake_extract):
            out = tools.tool_read_folder({"path": str(self.root)})
        self.assertIn("OFFICE_REAL_PATH_OK", out)
        self.assertNotIn("OUTSIDE_OFFICE_LEAK", out)
        self.assertIn((inner / "real.docx").resolve(), seen)
        self.assertFalse(any(self.outside == p or self.outside in p.parents for p in seen), seen)

    def test_images_never_see_outside_and_get_real_inner_path(self):
        inner = self.root / "node_modules" / "image_real"
        inner.mkdir(parents=True)
        (inner / "real.png").write_bytes(b"fake-png")
        (self.outside / "outside.png").write_bytes(b"fake-png")
        self._link("a_inner_image", inner, "junction")
        self._link("a_outside_image", self.outside, "junction")
        seen = []

        def fake_vision(path, *_args, **_kwargs):
            path = Path(path)
            seen.append(path)
            outside = self.outside == path or self.outside in path.parents
            return ("OUTSIDE_IMAGE_LEAK" if outside else "IMAGE_REAL_PATH_OK"), ""

        with mock.patch.object(tools, "_CHAT_PROVIDERS", [{"model": "stub"}]), \
             mock.patch.object(tools, "_ocr_backend", return_value="local"), \
             mock.patch.object(tools, "_vision_read_image", side_effect=fake_vision):
            out = tools.tool_read_folder({"path": str(self.root)})
        self.assertIn("IMAGE_REAL_PATH_OK", out)
        self.assertNotIn("OUTSIDE_IMAGE_LEAK", out)
        self.assertIn((inner / "real.png").resolve(), seen)
        self.assertFalse(any(self.outside == p or self.outside in p.parents for p in seen), seen)

    def test_search_fingerprint_uses_same_external_directory_guard(self):
        self._link("a_escape", self.outside, "junction")
        args = {"path": str(self.root), "query": "PLAIN_TREE_OK"}
        tools.tool_search_files(args)
        original = os.path.getmtime
        outside_stats = []

        def spy(path):
            if self.outside == Path(path) or self.outside in Path(path).parents:
                outside_stats.append(path)
            return original(path)

        with mock.patch("os.path.getmtime", side_effect=spy):
            tools.tool_search_files(args)
        self.assertEqual(outside_stats, [])

    def test_resume_has_no_repeat_omission_or_external_content(self):
        for name, marker in (("a.txt", "RESUME_A"), ("b.txt", "RESUME_B"), ("c.txt", "RESUME_C")):
            (self.root / name).write_text(marker + "-" + "x" * 9000, encoding="utf-8")
        (self.root / "plain.txt").unlink()
        self._link("a_escape", self.outside, "junction")
        first = tools.tool_read_folder({"path": str(self.root), "max_chars": 20000})
        second = tools.tool_read_folder({"path": str(self.root), "max_chars": 20000})
        self.assertIn("RESUME_A", first)
        self.assertIn("RESUME_B", first)
        self.assertNotIn("RESUME_C", first)
        self.assertIn("RESUME_C", second)
        self.assertNotIn("RESUME_A", second)
        self.assertNotIn("RESUME_B", second)
        self.assertNotIn("OUTSIDE_TREE_LEAK", first + second)
        self.assertIn("整夹读完", second)

    def test_batch_splits_back_into_files_even_after_a_file_is_added(self):
        """后端续跑补完要核对「上次整理进去的文件都还在」：一批要能按「〔文件：路径〕」拆回一个个文件，加了文件、分批变了也一样。"""
        body = {f"{i}.txt": f"第{i}份\n\n" + str(i) * 700 + "\n" for i in range(1, 6)}
        (self.root / "plain.txt").unlink()
        for name, text in body.items():
            (self.root / name).write_bytes(text.encode("utf-8"))

        def batches():
            events = []
            batchextract.walk_and_extract(self.root, batch_chars=2000, on_event=events.append)
            out = []
            for e in events:
                if e["type"] != "batch":
                    continue
                heads, texts = zip(*(piece.split("〕\n", 1) for piece in re.split(r"\n\n(?=〔文件：)", e["text"])))
                self.assertEqual([h[len("〔文件："):] for h in heads], e["files"])
                out.append(dict(zip((Path(f).name for f in e["files"]), texts)))
            return out

        before = batches()
        self.assertGreater(len(before[0]), 1, "前提：几个文件攒成一批")
        self.assertEqual({k: v for b in before for k, v in b.items()}, body)
        body["1a.txt"] = "新加的" * 200
        (self.root / "1a.txt").write_bytes(body["1a.txt"].encode("utf-8"))
        after = batches()
        self.assertNotEqual([list(b) for b in after][1:], [list(b) for b in before][1:], "前提：后面各批的分界跟着挪了")
        self.assertEqual({k: v for b in after for k, v in b.items()}, body)


if __name__ == "__main__":
    unittest.main()
