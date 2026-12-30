# -*- coding: utf-8 -*-
"""系统文件夹不混进「内容类」遍历（2026-09-23）的门禁——列目录与搜索早上已默认略过「版本备份」「_回收站」「_搜索结果」「_系统记录」，
这几条读内容的遍历漏了：
  ① 整夹读 / 速览：旧版本、删掉的草稿、以前的搜索结果被当成资料读进来；
  ② 批量整理成知识库：同样的东西进了知识库（重复、过时）；顺带修了一个真崩溃——密钥类文件（.env）排第一个时整个任务 UnboundLocalError，
     排后面时把上一个文件的正文顶着密钥文件的名字再收一遍；
  ③ 编程：素材夹里的「版本备份」（换掉的旧素材）被当成「还没接进代码的素材」点名、进素材清单、被拿来当近似素材提示；
     查「素材有没有被引用」时把回收站里删掉的代码、任务记录里的计划存档也算成引用。
钉死：默认略过且如实计进「略过」；带 include_system=true 或把路径直接指到那个文件夹照读（能力不少）；
**续读断点的数法不变**——系统文件夹里的文件照旧数进遍历序（升级前没做完的任务接着做时不会对不上位置、漏文件）。
全程临时目录、离线。
"""
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools
from owlagent_engine import batchextract, fsafety


class _Root(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="owl-sysdirs-"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.root / "_app")
        self._read = tools._ALLOW_FS_READ
        self._plan = list(tools._CODING_PLAN)
        self._files = list(tools._FILES_CHANGED_TURN)
        tools.set_fs_read(True)
        tools._FOLDER_READ_CURSOR.clear()
        tools._CODING_PLAN.clear()
        tools._FILES_CHANGED_TURN.clear()
        tools._READ_SERVED.clear()

    def tearDown(self):
        tools.set_fs_read(self._read)
        tools._FOLDER_READ_CURSOR.clear()
        tools._CODING_PLAN[:] = self._plan
        tools._FILES_CHANGED_TURN[:] = self._files
        tools._READ_SERVED.clear()
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.root, ignore_errors=True)

    def _folder(self):
        """遍历序（目录名排序）：a.txt → _回收站/old.txt → sub/b.txt → 版本备份/a.覆盖前备份.txt。"""
        d = self.root / "资料"
        for sub in ("sub", "版本备份", "_回收站"):
            (d / sub).mkdir(parents=True)
        (d / "a.txt").write_text("现行正文甲", encoding="utf-8")
        (d / "sub" / "b.txt").write_text("现行正文乙", encoding="utf-8")
        (d / "版本备份" / "a.覆盖前备份.txt").write_text("过时的旧版本", encoding="utf-8")
        (d / "_回收站" / "old.txt").write_text("删掉的草稿", encoding="utf-8")
        return d


class TestReadFolder(_Root):
    def test_default_skips_with_honest_note(self):
        out = tools.tool_read_folder({"path": str(self._folder())})
        self.assertIn("现行正文甲", out)
        self.assertIn("现行正文乙", out)
        self.assertNotIn("过时的旧版本", out)
        self.assertNotIn("删掉的草稿", out)
        self.assertIn(fsafety.SYSTEM_SKIP_REASON, out, "略过了什么要如实写进回执")

    def test_include_system_or_direct_path_still_reads(self):
        d = self._folder()
        out = tools.tool_read_folder({"path": str(d), "include_system": True})
        self.assertIn("过时的旧版本", out, "带 include_system：照读（能力一点不少）")
        self.assertIn("删掉的草稿", out)
        tools._FOLDER_READ_CURSOR.clear()
        out2 = tools.tool_read_folder({"path": str(d / "版本备份")})
        self.assertIn("过时的旧版本", out2, "路径直接指到版本备份里面＝明说要看，照读")

    def test_cursor_numbering_unchanged(self):
        # skip_files=2 → 跳过 a.txt 与 _回收站/old.txt（系统文件夹里的照旧数进遍历序），接着读 sub/b.txt
        out = tools.tool_read_folder({"path": str(self._folder()), "skip_files": 2})
        self.assertIn("现行正文乙", out, "断点数法没变：系统文件夹里的文件照旧占一个位置")
        self.assertNotIn("现行正文甲", out)

    def test_peek_skips_too(self):
        out = tools.tool_read_folder({"path": str(self._folder()), "peek": True})
        self.assertIn("现行正文甲", out)
        self.assertNotIn("过时的旧版本", out)
        self.assertIn(fsafety.SYSTEM_SKIP_REASON, out)


class TestBatchExtract(_Root):
    def _run(self, d, **kw):
        ev = []
        batchextract.walk_and_extract(d, on_event=ev.append, **kw)
        text = "\n".join(e["text"] for e in ev if e["type"] == "batch")
        done = [e for e in ev if e["type"] == "done"][0]
        return text, done, ev

    def test_knowledge_walk_skips_system_dirs(self):
        text, done, _ev = self._run(self._folder())
        self.assertIn("现行正文甲", text)
        self.assertIn("现行正文乙", text)
        self.assertNotIn("过时的旧版本", text, "旧版本不进知识库")
        self.assertNotIn("删掉的草稿", text, "删掉的草稿不进知识库")
        self.assertEqual(done["files"], 4, "系统文件夹里的照旧数（续跑断点对得上）")
        self.assertEqual(done["skip_reasons"].get(fsafety.SYSTEM_SKIP_REASON), 2, "如实计进略过")

    def test_include_system_flag(self):
        text, _done, _ev = self._run(self._folder(), include_system=True)
        self.assertIn("过时的旧版本", text)

    def test_sensitive_file_first_does_not_crash(self):
        d = self.root / "proj"
        d.mkdir()
        (d / ".env").write_text("KEY=FAKE\n", encoding="utf-8")
        (d / "a.txt").write_text("第一份资料正文", encoding="utf-8")
        text, done, ev = self._run(d)
        self.assertFalse([e for e in ev if e["type"] == "error"], "密钥类文件排第一个也不能让整个任务崩掉")
        self.assertIn("第一份资料正文", text)
        self.assertEqual(done["extracted"], 1)
        self.assertEqual(done["skipped"], 1)

    def test_sensitive_file_not_labelled_with_previous_text(self):
        d = self.root / "proj2"
        d.mkdir()
        (d / "a.txt").write_text("短资料甲", encoding="utf-8")
        (d / "z_secret.key").write_text("KEYDATA", encoding="utf-8")
        text, done, _ev = self._run(d)
        self.assertNotIn("z_secret.key", text, "密钥文件不能顶着上一个文件的正文被收进来")
        self.assertEqual(done["extracted"], 1)
        self.assertEqual(done["skipped"], 1)
        self.assertEqual(text.count("短资料甲"), 1)


class TestCodingAssets(_Root):
    def _project(self):
        proj = self.root / "game"
        (proj / "assets" / "版本备份").mkdir(parents=True)
        (proj / "assets" / "sprite-01.png").write_bytes(b"NEW")
        (proj / "assets" / "版本备份" / "sprite-01.覆盖前备份.png").write_bytes(b"OLD")
        (proj / "assets" / "new.png").write_bytes(b"N")
        (proj / "index.html").write_text('<img src="assets/sprite-01.png">', encoding="utf-8")
        return proj

    def test_backup_assets_not_reported_as_unwired(self):
        proj = self._project()
        (proj / "_系统记录").mkdir()
        (proj / "_系统记录" / "coding_plan.json").write_text('{"steps": [{"text": "接入 new.png", "status": "doing"}]}', encoding="utf-8")
        got = tools._unreferenced_project_assets(str(proj), fresh_only=False)
        self.assertEqual(got, ["new.png"], "换掉的旧素材不算没接线；计划存档里写着素材名也不算引用")

    def test_manifest_and_hint_ignore_backups(self):
        proj = self._project()
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
        mf = tools._assets_manifest()
        self.assertIn("sprite-01.png", mf)
        self.assertNotIn("覆盖前备份", mf, "素材清单不列换掉的旧素材")
        hint = tools._nearest_asset_hint("assets/sprite-02.png")
        self.assertNotIn("版本备份", hint, "近似素材提示不拿旧版本来指")

    def test_dependency_dirs_not_scanned(self):
        """node_modules / dist 里的代码不算项目代码（2026-09-23：此前连依赖目录的全部 js 一起读进内存，测试里量到 9GB）。"""
        proj = self._project()
        for d in ("node_modules/lib", "dist"):
            (proj / d).mkdir(parents=True)
            (proj / d / "index.js").write_text('load("assets/new.png")', encoding="utf-8")
        self.assertEqual(tools._unreferenced_project_assets(str(proj), fresh_only=False), ["new.png"],
                         "只有依赖 / 构建目录引用的素材仍算没接线")
        (proj / "game.js").write_text('load("assets/new.png")', encoding="utf-8")
        self.assertEqual(tools._unreferenced_project_assets(str(proj), fresh_only=False), [], "项目代码真引用照认")

    def test_too_broad_root_not_inferred(self):
        import tempfile as _tf
        tools._EXPLORE_HINTS.clear()
        tools._LAST_CWD = ""
        tmp_root = _tf.gettempdir()
        a = Path(_tf.mkdtemp(prefix="owl-hint-a-"))
        b = Path(_tf.mkdtemp(prefix="owl-hint-b-"))
        try:
            tools._EXPLORE_HINTS.extend([str(a / "x.js"), str(b / "y.js")])
            self.assertEqual(os.path.normcase(os.path.commonpath([str(a), str(b)])), os.path.normcase(tmp_root))
            self.assertEqual(tools._project_root(), "", "推出来的是系统临时目录本身：不当项目根（不扫整棵树、不往那落素材）")
        finally:
            tools._EXPLORE_HINTS.clear()
            shutil.rmtree(a, ignore_errors=True)
            shutil.rmtree(b, ignore_errors=True)

    def test_recycled_code_is_not_a_reference(self):
        proj = self._project()
        (proj / "_回收站").mkdir()
        (proj / "_回收站" / "old.js").write_text('load("assets/new.png")', encoding="utf-8")
        tools._FILES_CHANGED_TURN.append({"path": str(proj / "index.html"), "op": "edit"})
        self.assertEqual(tools._referenced_in_project(proj / "assets" / "new.png"), [], "回收站里删掉的代码不算还在引用")
        (proj / "game.js").write_text('load("assets/new.png")', encoding="utf-8")
        self.assertTrue(tools._referenced_in_project(proj / "assets" / "new.png"), "现行代码真引用照认")


class TestDelegateMergeSkipsSystemDirs(_Root):
    def test_subagent_system_records_not_merged(self):
        main = self.root / "main"
        sub = self.root / "sub1"
        main.mkdir()
        for rel, body in (("src/app.js", "子任务写的代码"), ("版本备份/app.覆盖前备份.js", "子任务的旧版本"),
                          ("_系统记录/coding_plan.json", '{"steps": []}'), ("_系统记录/项目进展.md", "子任务的档案"),
                          ("_回收站/tmp.js", "子任务删掉的"), ("_搜索结果/搜索结果_x.md", "子任务的搜索"),
                          ("coding_plan.json", '{"steps": []}')):
            f = sub / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(body, encoding="utf-8")
        merged = tools._merge_delegate_workspaces(main, [(0, sub)])
        self.assertEqual([Path(p).relative_to(main).as_posix() for p, _i, _r in merged], ["src/app.js"],
                         "只合并产出；子代理的计划存档 / 进展档案 / 改前留底 / 回收站 / 搜索结果都不搬")
        self.assertFalse((main / "_系统记录").exists(), "子代理的计划存档绝不能变成主对话自己的计划")
        self.assertFalse((main / "coding_plan.json").exists())


class TestConversationFilesSkipRecords(_Root):
    def test_records_not_listed_as_conversation_docs(self):
        for name in ("报告.docx", "coding_plan.json", "项目进展.md", "搜索结果_NEEDLE_20260901_101010_ab12.md", "要点.md"):
            (self.root / name).write_text("x", encoding="utf-8")
        names = sorted(f["name"] for f in tools.list_conversation_files())
        self.assertEqual(names, ["报告.docx", "要点.md"], "计划存档 / 进展档案 / 旧式搜索结果不是用户的文稿，不进清单")


if __name__ == "__main__":
    unittest.main()
