# -*- coding: utf-8 -*-
"""门禁：引擎 CLI `materials` 子命令（微信资料整理·不靠密钥·归集明文资料→抽 markdown）的流式契约。

这是把「资料整理」前半截接进后端长任务的引擎侧接缝：后端将 spawn `python -m owlagent_engine.cli materials`、
从 stdin 喂 {dest,source_roots?,with_md?}、按 JSONL 边收边汇报。本门禁用**显式 source_roots**喂一个临时假
源目录（绝不触碰真微信），钉死——正常归集+抽 md 后吐出带 phase 的 start/进度事件、一条汇总 materials_stats
（数字如实、分类正确、文档抽成了 md）、最后一条 done；没给 dest／坏 JSON 都吐友好 error；各阶段内部的 done
不外传（全程只有一个总 done，后端据此判结束）。归集/抽取核心另有 test_wechat_materials 11 条门禁，本文件只钉「CLI 接缝」。
"""
import argparse
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

from owlagent_engine import cli


def _run(req):
    """以假 stdin 喂请求、捕获 stdout，调 cmd_materials，返回逐行解析出的事件列表。"""
    buf = io.StringIO()
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
    try:
        with contextlib.redirect_stdout(buf):
            cli.cmd_materials(argparse.Namespace())
    finally:
        sys.stdin = old_stdin
    return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]


class TestCliMaterials(unittest.TestCase):
    def setUp(self):
        self.src = tempfile.mkdtemp()
        self.dest = tempfile.mkdtemp()
        with open(os.path.join(self.src, "note.txt"), "w", encoding="utf-8") as f:
            f.write("销售要点：客户最关心交付周期与价格，本地部署是卖点。")
        from PIL import Image  # 真 PNG（识图器会真打开它缩略；假字节会走「读不出图片」分支；≥160px 才不当小图标跳过）

        Image.new("RGB", (400, 300), (60, 120, 200)).save(os.path.join(self.src, "pic.png"), "PNG")

    def tearDown(self):
        shutil.rmtree(self.src, ignore_errors=True)
        shutil.rmtree(self.dest, ignore_errors=True)

    def _stats(self, events):
        st = [e for e in events if e.get("type") == "materials_stats"]
        self.assertEqual(len(st), 1, "应恰有一条汇总 materials_stats")
        return st[0]

    def test_happy_harvest_then_markdown(self):
        events = _run({"dest": self.dest, "source_roots": [self.src], "with_md": True})
        types = [e.get("type") for e in events]
        # 起手有带 phase 的 start（归集阶段），收尾恰一个 done
        self.assertIn("start", types)
        starts = [e for e in events if e.get("type") == "start"]
        self.assertTrue(any(e.get("phase") == "harvest" for e in starts))
        self.assertEqual(types[-1], "done")
        self.assertEqual(types.count("done"), 1, "全程只能有一个总 done")
        st = self._stats(events)
        self.assertEqual(st["collected"], 2)
        self.assertEqual(st["by_category"]["文档"], 1)
        self.assertEqual(st["by_category"]["图片"], 1)
        self.assertEqual(st["dest_dir"], os.path.join(self.dest, "微信资料整理"))
        # 文档（note.txt）应被抽成 markdown
        self.assertGreaterEqual(st["md_written"], 1)
        # 真把 md 落盘到「提取文字」
        md_dir = os.path.join(self.dest, "微信资料整理", "提取文字")
        self.assertTrue(os.path.isdir(md_dir))
        self.assertTrue(any(n.endswith(".md") for n in os.listdir(md_dir)))

    def test_stats_carries_full_backend_contract(self):
        # materials_stats 的字段名＝引擎→后端的契约：apps/backend/src/materials/executor.ts 按这些 snake_case 键
        # 映射成任务进度（归集数/去重/敏感不收/.dat/字节数/分类/抽稿数/未转写音视频…）。谁在引擎这端改名或删键，
        # 后端会静默读成 0/undefined（跨 Python↔TS 没法共享常量、只能从源头这端钉）——故把整套键钉死，改名即红。
        st = self._stats(_run({"dest": self.dest, "source_roots": [self.src], "with_md": True}))
        harvest_keys = ["dest_dir", "scanned", "collected", "duplicates", "skipped_junk",
                        "skipped_sensitive", "copy_failed", "dat_images", "bytes_collected",
                        "by_category", "notes"]
        extract_keys = ["docs_seen", "md_written", "doc_skipped", "media_seen",
                        "media_transcribed", "media_pending",
                        "img_seen", "img_described", "img_pending"]
        for k in harvest_keys + extract_keys:
            self.assertIn(k, st, "materials_stats 缺字段「%s」——后端 executor.ts 在读它，改名/删键须两端一起动" % k)

    def test_providers_enable_image_describe(self):
        """payload 带 providers（能识图的对话模型）→ 归集来的图片也识别成 markdown（用户 2026-07-22）。
        不连真模型：mock 掉识图底层，钉死「带 providers→图片出 md、stats 如实计数、标注「图片识别」」这条链。"""
        from unittest import mock

        def fake_vision(providers, system, user, images, status_cb=None, timeout=180):
            return "图上文字：型号 XJ-125；这是一块产品铭牌。"

        with mock.patch("owlagent_engine.digest._vision_describe", fake_vision):
            events = _run({
                "dest": self.dest, "source_roots": [self.src], "with_md": True,
                "providers": [{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}],
            })
        st = self._stats(events)
        self.assertEqual(st["img_seen"], 1)
        self.assertEqual(st["img_described"], 1, "能识图的对话模型在：图片必须识别成文字稿")
        self.assertEqual(st["img_pending"], 0)
        md_dir = os.path.join(self.dest, "微信资料整理", "提取文字")
        bodies = []
        for n in os.listdir(md_dir):
            with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                bodies.append(f.read())
        self.assertTrue(any("XJ-125" in b and "图片识别" in b for b in bodies), "识别正文落进了「提取文字」")

    def test_no_providers_images_pending_honestly(self):
        """payload 不带 providers → 图片如实计 pending、不识别、绝不报错（与音视频同一条铁律）。"""
        st = self._stats(_run({"dest": self.dest, "source_roots": [self.src], "with_md": True}))
        self.assertEqual(st["img_seen"], 1)
        self.assertEqual(st["img_described"], 0)
        self.assertEqual(st["img_pending"], 1)
        self.assertTrue(any("未识别" in n for n in st["notes"]), "notes 必须如实点明图片未识别及原因")

    def test_with_md_false_skips_extraction(self):
        events = _run({"dest": self.dest, "source_roots": [self.src], "with_md": False})
        st = self._stats(events)
        self.assertEqual(st["collected"], 2)
        self.assertNotIn("md_written", st)   # 没抽 md 时不报抽取数字
        self.assertEqual([e.get("type") for e in events][-1], "done")

    def test_dat_counted_not_collected(self):
        # .dat 混淆图：单独计数、不收进资料夹（绝不假装不存在）
        with open(os.path.join(self.src, "img.dat"), "wb") as f:
            f.write(b"obfuscated")
        st = self._stats(_run({"dest": self.dest, "source_roots": [self.src]}))
        self.assertEqual(st["dat_images"], 1)
        self.assertEqual(st["collected"], 2)   # 仍只收 note.txt + pic.png

    def test_resume_run_twice_no_duplication(self):
        # 用户实机点名的坑：中止后点「继续整理」绝不能把已抽过的稿子重抽、更不能堆 _2/_3 副本。
        # 后端点「继续整理」时就是在**同一个 dest** 上再 spawn 一遍这个 `materials` 子命令——这里照样连跑
        # 两遍，把整条 CLI 接缝（归集→抽 md）的断点重续钉死：第二遍归集认出源里两份全是「先前已归集」
        # （不重拷、不翻倍），抽取认出已抽过（md_written=0、绝不重抽），「提取文字」里的 md 一字不差、绝无 _2/_3。
        md_dir = os.path.join(self.dest, "微信资料整理", "提取文字")
        doc_dir = os.path.join(self.dest, "微信资料整理", "文档")

        # 第一遍：正常归集 + 抽 md（note.txt → note.md，pic.png 是图片不抽）
        st1 = self._stats(_run({"dest": self.dest, "source_roots": [self.src], "with_md": True}))
        self.assertEqual(st1["collected"], 2)
        self.assertEqual(st1["md_written"], 1)
        md_after_1 = sorted(os.listdir(md_dir))
        self.assertEqual(md_after_1, ["note.md"])

        # 第二遍（＝点「继续整理」）：同一 dest 再跑一遍
        st2 = self._stats(_run({"dest": self.dest, "source_roots": [self.src], "with_md": True}))
        # 归集：接续认领已归集的两份（collected 仍如实计已在的），源里两份全被认成内容重复、绝不再拷
        self.assertEqual(st2["collected"], 2)
        self.assertEqual(st2["duplicates"], 2)
        self.assertEqual(st2["copy_failed"], 0)
        # 抽取：仍走过 note.txt，但认出已抽过 → 一个都不重抽
        self.assertEqual(st2["docs_seen"], 1)
        self.assertEqual(st2["md_written"], 0)
        # 「提取文字」里 md 一字不差、没冒出 _2/_3 副本
        md_after_2 = sorted(os.listdir(md_dir))
        self.assertEqual(md_after_2, md_after_1)
        self.assertFalse(any("_2" in n or "_3" in n for n in md_after_2), "续跑绝不能堆 _2/_3 md 副本")
        # 文档夹里也只剩原来那一份，没被重拷成 note_2.txt
        self.assertEqual(sorted(os.listdir(doc_dir)), ["note.txt"])

    def test_missing_dest_is_friendly_error(self):
        events = _run({"source_roots": [self.src]})
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "error")
        self.assertIn("dest", events[0]["error"])

    def test_bad_json_is_friendly_error(self):
        events = _run("{not json")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "error")

    def test_registered_subcommand(self):
        parser = cli.build_parser()
        ns = parser.parse_args(["materials"])
        self.assertIs(ns.func, cli.cmd_materials)


if __name__ == "__main__":
    unittest.main()
