# -*- coding: utf-8 -*-
"""9/27 第三份本机自检·第三批（引擎侧）：
  ① 检查 / 测试系统本身的一轮（F-04）：判句与后端同一份语料；规则包一律只列名字（要用 load_rules 取），平常一轮一个字不变；
  ② 两对规矩打架（F-07）：角色工作原则在先后表上有位置，「文件里只留正文」时依据改在气泡里交代；
  ③ 建技能时点出正文引用了模型手上没有的东西（F-20）；
  ④ 本机图片交给改图 / 抠图 / 图生视频（F-12）；
  ⑤ save_to 存进工作区子文件夹的，根目录不再另留一份（F-06）。"""
import json
import os
import unittest

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import prompt as P

_CORPUS = os.path.join(os.path.dirname(__file__), "fixtures", "meta_turn_corpus.json")


class TestMetaTurn(unittest.TestCase):
    def tearDown(self):
        P._META_TURN["on"] = False

    def test_same_corpus_as_backend(self):
        with open(_CORPUS, encoding="utf-8") as f:
            c = json.load(f)
        for s in c["yes"]:
            self.assertTrue(P._META_TURN_RE.search(s), "该认：" + s)
        for s in c["no"]:
            self.assertFalse(P._META_TURN_RE.search(s), "不该认：" + s)

    def _msgs(self, text):
        return [{"role": "user", "content": text}]

    def test_rule_packs_name_only_on_meta_turn(self):
        text = "请自检一下系统：出一份 PPT、剪一段视频、写个小脚本跑一下命令，逐项写清哪里有问题"
        tools_on = {"make_document", "make_video", "run_command", "write_file", "load_rules", "make_image", "browser"}
        P.set_meta_turn(self._msgs(text))
        self.assertTrue(P._META_TURN["on"])
        got = P.select_rule_packs(self._msgs(text), tools_on)
        self.assertEqual(list(got), [], "检查系统本身的一轮：规则包一律不附全文")
        self.assertTrue(len(got.overflow) >= 1, "都列在名字里（要用 load_rules 取）")
        P.set_meta_turn(self._msgs("帮我做一份产品介绍 PPT"))
        self.assertFalse(P._META_TURN["on"])
        self.assertIn("ppt", list(P.select_rule_packs(self._msgs("帮我做一份产品介绍 PPT"), tools_on)), "平常一轮照旧附上")

    def test_meta_turn_without_load_rules_keeps_packs(self):
        text = "请自检一下系统：做一份 PPT"
        P.set_meta_turn(self._msgs(text))
        got = P.select_rule_packs(self._msgs(text), {"make_document"})
        self.assertIn("ppt", list(got), "这一轮取不了全文（没有 load_rules）：照旧有词就附（铁律 0）")


class TestRolePrinciplesRank(unittest.TestCase):
    """F-07 两对规矩打架：角色工作原则「文档只保留目录与正文」vs 应答协议「交付文件文末写参考资料」。
    角色工作原则在先后表上有了位置（与长期记忆里的偏好同档、压过默认做法）；来源写在哪那句写明「只留正文」时怎么办——依据不丢，改在气泡里交代。"""

    def test_rank_and_where_sources_go(self):
        rp = P.RESPONSE_PROTOCOL
        table = rp[rp.index("【规矩打架时听谁的】"):]
        self.assertIn("④ 长期记忆里的偏好与角色工作原则", table)
        self.assertLess(table.index("角色工作原则"), table.index("⑥ 默认做法"), "排在默认做法（含八步结构）前面")
        where = rp[rp.index("**来源写在哪分场合**"):rp.index("⑤ 适用条件与边界")]
        self.assertIn("写进文件文末的「参考资料」", where, "默认做法照旧")
        self.assertIn("角色工作原则或用户要文件里只留正文的，文末也不附，依据改在气泡里交代一句", where)


class TestSkillForeignRefs(unittest.TestCase):
    """F-20：建技能时，回执逐项点出正文里引用了模型手上没有的东西（别家工具名 / 「技能N」编号 / 相对位置 / 找不到的路径）；
    只作提醒、照样保存；平常的技能一个字不多。"""

    TEXT = ("作为子代理被技能二/三/四/五调用，也可拉知识官技能八禁用词词库。资料在本文件夹的上两级，"
            "用 Read 或 python 读取；跑脚本用 Bash，查找用「Grep」。")

    def test_lists_each_kind(self):
        from owlagent_engine import sidetools as S

        j = "；".join(S.skill_foreign_refs(self.TEXT))
        self.assertIn("别家的工具名 Read、Bash、Grep（这里对应的是 read_file、run_command、search_files）", j)
        self.assertIn("「技能二」", j)
        self.assertIn("「本文件夹」「上两级」", j)

    def test_plain_skill_and_english_prose_add_nothing(self):
        from owlagent_engine import sidetools as S

        plain = ("定位：帮销售写开场白。流程：先问清客户行业，再按这个技能一步步写，技能十分讲究分寸。"
                 "Read the room first. Please Edit the draft before sending.")
        self.assertEqual(S.skill_foreign_refs(plain), [])

    def test_paths_local_vs_cloud(self):
        import tempfile
        from unittest import mock

        from owlagent_engine import sidetools as S

        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ):
            here = d
            if os.name != "nt":
                # 临时根可以在任意挂载点。用支持的 ~/ 写法指向同一临时目录，照常核实真实文件。
                os.environ["HOME"] = os.path.dirname(d)
                here = "~/" + os.path.basename(d)
                self.assertTrue(os.path.samefile(os.path.expanduser(here), d))
            gone = os.path.join(here, "没有这个夹", "总表.xlsx")
            text = "先读 %s ，再对照 %s 里的清单" % (gone, here)
            with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": ""}):
                j = "；".join(S.skill_foreign_refs(text))
            self.assertIn("这台电脑上找不到的路径 " + gone, j)
            self.assertNotIn(here + "、", j)
            self.assertNotIn(here + "；", j)
            self.assertEqual(j, "这台电脑上找不到的路径 " + gone)
            with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "1"}), \
                    mock.patch.object(os.path, "exists", side_effect=AssertionError("云端不能探测本机文件")):
                c = "；".join(S.skill_foreign_refs(text))
                if os.name != "nt":
                    self.assertIn("/tmp/总表.xlsx", "；".join(S.skill_foreign_refs("先读 /tmp/总表.xlsx")))
            self.assertIn(gone + "、" + here, c)
            self.assertIn("云端只认本对话工作区", c, "云端不替人探本机路径在不在，只说用不上")
            self.assertNotIn("找不到", c)

    def test_receipt_notes_it_and_still_saves(self):
        out = tools.tool_create_skill({"name": "销售话术合规自查", "prompt": self.TEXT})
        self.assertIn("引用了你手上没有的东西", out["text"])
        self.assertIn("Read、Bash", out["text"])
        self.assertEqual(out["side"]["skill"]["name"], "销售话术合规自查", "照样保存")
        plain = tools.tool_create_skill({"name": "开场白", "prompt": "定位：写开场白。流程：先问行业再写。"})
        self.assertNotIn("引用了你手上没有的东西", plain["text"])


class TestSaveToNoRootCopy(unittest.TestCase):
    """save_to 存进对话工作区子文件夹的成品，根目录不再另留一份（F-06）：按名读、已有文件清单、计划核对都照样找得到；
    存到工作区外的照旧留一份并写明；不指定位置的照旧在根目录。"""

    def setUp(self):
        import shutil  # noqa: F401
        import tempfile
        from unittest import mock

        self.tmp = tempfile.mkdtemp(prefix="oa_c5_")
        self.ws = os.path.join(self.tmp, "ws")
        os.makedirs(self.ws)
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.ws, "OWLAGENT_APP_DATA": self.tmp, "OWLAGENT_PUBLIC_MODE": ""})
        self._env.start()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)
        tools._READ_SERVED.clear()

    def tearDown(self):
        import shutil

        tools.set_fs_write(self._w)
        tools._READ_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make(self, save_to=None, title="周报"):
        args = {"content": "# 周报\n本周要点", "format": "txt", "title": title}
        if save_to is not None:
            args["save_to"] = save_to
        return tools.run_tool("make_document", args)

    def test_workspace_subfolder_single_copy_and_found_by_name(self):
        import time

        from owlagent_engine import convmirror

        t0 = time.time() - 1
        out, _ = self._make("周报夹")
        self.assertTrue(os.path.isfile(os.path.join(self.ws, "周报夹", "周报.txt")), out)
        self.assertFalse(os.path.isfile(os.path.join(self.ws, "周报.txt")), "根目录不再多留一份")
        self.assertNotIn("另留了一份", out)
        self.assertIn("周报夹/周报.txt", [f["name"] for f in tools.list_conversation_files()], "已有文件清单按相对位置列出")
        self.assertTrue(convmirror.docs_changed_since(t0), "计划核对认得出这份新成品")
        back = tools.tool_read_file({"path": "周报"})
        self.assertIn("本周要点", back["text"] if isinstance(back, dict) else back, "按名（不带扩展名）读得到")

    def test_outside_workspace_keeps_root_copy_and_says_so(self):
        dest = os.path.join(self.tmp, "项目夹")
        out, _ = self._make(dest)
        self.assertTrue(os.path.isfile(os.path.join(dest, "周报.txt")), out)
        self.assertTrue(os.path.isfile(os.path.join(self.ws, "周报.txt")), "存到工作区外：工作区根目录照旧留一份")
        self.assertIn("对话工作区里另留了一份", out)

    def test_no_save_to_unchanged(self):
        out, _ = self._make()
        self.assertTrue(os.path.isfile(os.path.join(self.ws, "周报.txt")), out)
        self.assertNotIn("另留了一份", out)

    def test_moved_away_no_longer_counts(self):
        from owlagent_engine import convmirror

        self._make("周报夹")
        os.remove(os.path.join(self.ws, "周报夹", "周报.txt"))
        self.assertNotIn("周报夹/周报.txt", [f["name"] for f in tools.list_conversation_files()])
        self.assertIsNone(convmirror.saved_in_workspace("周报.txt"))


class TestLocalImagePath(unittest.TestCase):
    """F-12：本机图片交给改图 / 抠图 / 图生视频（image_path）。与 read_file 同一套防护；只作本次调用的源图、不塞进对话图片池；
    试运行与真调同一处核对；不给 image_path 时一个字不变。"""

    ATTRS = ("_IMAGE_GEN", "_VIDEO_GEN", "_VIDEO_SOURCE", "_VIDEO_SOURCES", "_CONV_IMAGES", "_ALLOW_FS_READ")

    def setUp(self):
        import tempfile
        from unittest import mock

        from PIL import Image

        self._saved = {a: getattr(tools, a) for a in self.ATTRS}
        tools._VIDEO_SOURCE, tools._VIDEO_SOURCES, tools._CONV_IMAGES = None, [], []
        tools.set_fs_read(True)
        self.tmp = tempfile.mkdtemp(prefix="oa_imgpath_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp, "OWLAGENT_APP_DATA": self.tmp, "OWLAGENT_PUBLIC_MODE": ""})
        self._env.start()
        im = Image.new("RGB", (64, 64), (255, 255, 255))
        for x in range(12, 52):
            for y in range(12, 52):
                im.putpixel((x, y), (200, 30, 30))
        self.png = os.path.join(self.tmp, "产品图.png")
        im.save(self.png)
        with open(self.png, "rb") as f:
            import base64

            self.b64 = base64.b64encode(f.read()).decode("ascii")

    def tearDown(self):
        import shutil

        for a, v in self._saved.items():
            setattr(tools, a, v)
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_cutout_by_path(self):
        out = tools.tool_cutout_image({"image_path": self.png})
        self.assertIsInstance(out, dict, out)
        self.assertEqual(out["side"]["file"]["name"], "产品图-抠图")
        self.assertIn("「产品图.png」抠好了", out["text"])
        self.assertEqual(tools._CONV_IMAGES, [], "不塞进对话图片池（不改「最近一张」指的是哪张）")
        rel = tools.tool_cutout_image({"image_path": "产品图.png"})
        self.assertIsInstance(rel, dict, "本对话工作区里的相对位置也认")
        none = tools.tool_cutout_image({})
        self.assertIn("没找到要抠的图", none, "不给 image_path：照旧只认对话里的图")
        from PIL import Image

        small = os.path.join(self.tmp, "小图.png")
        im = Image.new("RGB", (64, 64), (255, 255, 255))
        im.putpixel((32, 32), (10, 10, 10))
        im.save(small)
        hard = tools.tool_cutout_image({"image_path": small})
        self.assertTrue(hard["text"].startswith("「小图.png」抠出来了，但"), "抠得不理想的那句也带上是哪张")

    def test_edit_by_path_passes_the_file_itself(self):
        from unittest import mock

        from owlagent_engine import image as image_mod
        from owlagent_engine import mediatools as M

        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x.invalid/v1", "apiKey": "K", "model": "gpt-image-1"})
        tools.set_conv_images([{"b64": "对话里的图", "mime": "image/png"}])
        seen = {}

        def fake_edit(base, key, model, prompt, b64, mime, size, timeout=300, **kw):
            seen.update(b64=b64, mime=mime)
            return [{"b64": "AAAA", "mime": "image/png"}]

        with mock.patch.object(image_mod, "edit_image", side_effect=fake_edit), \
                mock.patch.object(M, "_auto_save_assets_to_project", return_value=[]):
            out = M.tool_edit_image({"prompt": "背景换成浅灰，产品不动", "image_path": self.png})
        self.assertEqual(seen.get("b64"), self.b64, "交给模型的就是本机那张图")
        self.assertIn("已按「产品图.png」改好", out["text"])
        dry = M.paid_dry_run("edit_image", {"prompt": "背景换成浅灰", "image_path": self.png, "dry_run": True})
        self.assertIn("改哪张：" + self.png, dry)
        self.assertNotIn("还没有可改的图", dry)

    def test_video_first_frame_and_reference(self):
        from unittest import mock

        from owlagent_engine import mediatools as M
        from owlagent_engine import video

        tools.set_video_gen({"type": "openai-compatible", "baseURL": "https://ark.cn-beijing.volces.com/api/v3", "model": "doubao-seedance-2-5"})
        calls = []

        def fake_gen(*a, **kw):
            calls.append(kw)
            return {"b64": "AAAA", "mime": "video/mp4"}

        with mock.patch.object(video, "generate_video", side_effect=fake_gen), \
                mock.patch.object(M, "_auto_save_assets_to_project", return_value=[]):
            first = M.tool_make_video({"prompt": "镜头缓缓推近", "image_path": self.png})
            tools._VIDEO_SOURCES = [{"b64": "最近的图", "mime": "image/png"}]
            ref = M.tool_make_video({"prompt": "以第一张参考图的产品为主角", "image_path": self.png, "reference_last_images": 1})
        self.assertEqual(calls[0].get("image_b64"), self.b64, "单独给：当首帧")
        self.assertIn("首帧用的是「产品图.png」", first["text"])
        refs = calls[1].get("reference_images") or []
        self.assertEqual([r.get("b64") for r in refs], [self.b64, "最近的图"], "还要参考素材：排第一张参考图")
        self.assertIsNone(calls[1].get("image_b64"), "首帧与参考互斥")
        dry = M.paid_dry_run("make_video", {"prompt": "镜头推近", "image_path": self.png, "dry_run": True})
        self.assertIn("让「%s」动起来（当首帧）" % self.png, dry)
        self.assertNotIn("对话里还没有图", dry)

    def test_guards(self):
        from owlagent_engine import mediatools as M

        txt = os.path.join(self.tmp, "说明.txt")
        with open(txt, "w", encoding="utf-8") as f:
            f.write("不是图")
        self.assertIn("不是图片", M._image_at(txt)[1])
        self.assertIn("没找到这张图", M._image_at(os.path.join(self.tmp, "没有.png"))[1])
        key = os.path.join(os.path.expanduser("~"), ".ssh", "id_rsa.png")
        self.assertIn("安全红线", M._image_at(key)[1], "密钥 / 凭据类位置与 read_file 同一道闸")
        big = M._image_at(self.png, max_bytes=100)[1]
        self.assertIn("交不给模型", big)
        tools.set_fs_read(False)
        self.assertIn("读不了本机文件", M._image_at(self.png)[1], "外部通道 / 定时任务（没开读本机文件）不读")
        self.assertIn("读不了本机文件", tools.tool_cutout_image({"image_path": self.png}))


if __name__ == "__main__":
    unittest.main()
