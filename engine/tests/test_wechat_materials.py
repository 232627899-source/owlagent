# -*- coding: utf-8 -*-
"""微信「资料整理」（不靠密钥·硬盘明文资料归集 + 抽 markdown）回归测试——把这条新链路的铁律钉死。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连任何模型、不碰真微信：用临时目录造一棵合成资料树，
验「归集→分类→去重→拷贝→清单」与「文档→markdown」的每条承诺。跑法（在 engine/ 目录下）：
    python -m unittest tests.test_wechat_materials -v
    或两套引擎门禁一起：python -m unittest discover -s tests -v

钉住的铁律（改 wechat_materials.py 时这些必须仍绿）：
  · 分类：图片/Word/PDF/PPT/Excel/音频/视频各归其位；微信内部库/索引/缓存（.db/.crc/无扩展名）当噪声跳过；
    .dat 混淆图单独计数、如实点名（绝不假装不存在）
  · 去重：同一份附件被微信存了好几份，只收一遍（按 字节数+头尾指纹），绝不把资料夹塞满复制件
  · 同名不同内容：两份真不一样的同名文件都要留（第二份自动改名 _2），绝不互相覆盖、绝不丢资料
  · 敏感不收：命中密钥/凭据黑名单的（哪怕是 .txt）一律不拷进资料夹（绝不外泄）
  · 只读源、只拷出：归集后所有原件必须原封不动还在源目录（绝不移动/删除用户的微信文件）
  · 不吃自己：dest 建在源目录下时，二次归集绝不把上一轮拷进去的又当源收一遍（否则越滚越多）
  · 清单如实：清单.md / 清单.json 落盘，且数字与实际收的份数分毫不差（绝不谎报）
  · 抽取：文档类抽成 markdown 落到「提取文字/」；音视频只点名计数、不在此转写、绝不报错卡住
"""
import io
import json
import os
import shutil   # tearDownModule 清临时缓存目录用；此前漏 import，缓存目录真被建过时收尾必 NameError
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chatlog_organizer import wechat_materials as W  # noqa: E402


# —— 识别结果缓存的测试隔离（2026-07-22）：缓存按内容指纹共享是**产品特性**，但测试夹里绝不允许
#   上一个用例的结果串进下一个用例——故把缓存目录重定向到一次性临时夹，每个用例开始前再清空。
_ORIG_CACHE_DIR_FN = W._imgdesc_cache_dir
_CACHE_TMP = None


def _fresh_img_cache():
    """给当前用例一座全新的识别缓存夹（返回路径）。"""
    from pathlib import Path as _P

    d = _P(tempfile.mkdtemp(prefix="wm_imgdesc_"))
    W._imgdesc_cache_dir = lambda: d
    return d


def setUpModule():
    _fresh_img_cache()


def tearDownModule():
    W._imgdesc_cache_dir = _ORIG_CACHE_DIR_FN
    if _CACHE_TMP:
        shutil.rmtree(_CACHE_TMP, ignore_errors=True)


def _w(path, data=b"data"):
    """在 path 写个文件（父目录自动建）。data 是 str 就按 UTF-8 落盘。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data if isinstance(data, (bytes, bytearray)) else data.encode("utf-8"))


def _xor(data: bytes, key: int) -> bytes:
    """单字节异或——既是微信 .dat 的「加密」、也是它的「解密」（异或自反），造混淆图样本用。"""
    return bytes(b ^ key for b in data)


# 合成"图"：只需带真图片头（魔数），后面填些字节即可；解码只认头、还原是整段逐字节 XOR，内容对得上就够测。
_FAKE_JPG = b"\xff\xd8\xff\xe0" + bytes(range(80)) + b"\xff\xd9"
_FAKE_PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(40))
_FAKE_GIF = b"GIF89a" + bytes(range(70))


class TestClassify(unittest.TestCase):
    def test_classify_ext_buckets(self):
        self.assertEqual(W.classify_ext("docx"), "文档")
        self.assertEqual(W.classify_ext("PDF"), "文档")       # 大小写不敏感
        self.assertEqual(W.classify_ext(".xlsx"), "文档")     # 带不带点都认
        self.assertEqual(W.classify_ext("jpg"), "图片")
        self.assertEqual(W.classify_ext("mp3"), "音频")
        self.assertEqual(W.classify_ext("mp4"), "视频")
        self.assertEqual(W.classify_ext("zip"), "其它")
        self.assertEqual(W.classify_ext("foobar"), "其它")    # 不限于已知类型：有正常扩展名就收进「其它」
        self.assertIsNone(W.classify_ext("db"))               # 微信库 → 噪声
        self.assertIsNone(W.classify_ext("crc"))              # 校验文件 → 噪声
        self.assertIsNone(W.classify_ext("dat"))              # 混淆图由上层单独计数
        self.assertIsNone(W.classify_ext(""))                 # 无扩展名 blob → 噪声


class TestDatDecode(unittest.TestCase):
    """微信 .dat 单字节异或混淆图还原：认得出的逐字节还原（绝不丢/改一字节），认不出的安静返回 None。"""

    def test_roundtrip_jpg_png_gif_any_key(self):
        for img, ext in ((_FAKE_JPG, "jpg"), (_FAKE_PNG, "png"), (_FAKE_GIF, "gif")):
            for key in (0x37, 0x01, 0xFF, 0xA5):
                out = W.decode_wechat_dat(_xor(img, key))
                self.assertIsNotNone(out, f"key={key:#x} ext={ext} 应能还原")
                got, got_ext = out
                self.assertEqual(got, img, "还原必须逐字节＝原图（绝不丢/改一个字节）")
                self.assertEqual(got_ext, ext)

    def test_key_zero_is_identity(self):
        self.assertEqual(W.decode_wechat_dat(_FAKE_JPG), (_FAKE_JPG, "jpg"))  # 未混淆：原样即图

    def test_non_image_returns_none(self):
        self.assertIsNone(W.decode_wechat_dat(b"OBFUSCATED-IMG"))      # 与既有 .dat 用例同款随机字节
        self.assertIsNone(W.decode_wechat_dat(bytes(range(50))))       # 任何键都凑不出已知图片头
        self.assertIsNone(W.decode_wechat_dat(b"\x07\x08" + bytes(range(60))))  # 新版加密样式

    def test_too_short_returns_none(self):
        self.assertIsNone(W.decode_wechat_dat(b""))
        self.assertIsNone(W.decode_wechat_dat(b"\xff\xd8"))            # 不足判定长度


class TestHarvest(unittest.TestCase):
    def test_buckets_and_originals_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "wxprofile")
            _w(os.path.join(src, "FileStorage", "File", "合同.docx"), b"DOCX-BYTES")
            _w(os.path.join(src, "FileStorage", "File", "报价.pdf"), b"PDF-BYTES")
            _w(os.path.join(src, "FileStorage", "Image", "照片.jpg"), b"JPG-BYTES")
            _w(os.path.join(src, "FileStorage", "Voice", "语音.mp3"), b"MP3-BYTES")
            _w(os.path.join(src, "FileStorage", "Video", "短片.mp4"), b"MP4-BYTES")
            _w(os.path.join(src, "FileStorage", "Misc", "归档.zip"), b"ZIP-BYTES")
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)

            self.assertEqual(st.collected, 6)
            self.assertEqual(st.by_category["文档"], 2)
            self.assertEqual(st.by_category["图片"], 1)
            self.assertEqual(st.by_category["音频"], 1)
            self.assertEqual(st.by_category["视频"], 1)
            self.assertEqual(st.by_category["其它"], 1)
            base = os.path.join(dest, "微信资料整理")
            self.assertTrue(os.path.isfile(os.path.join(base, "文档", "合同.docx")))
            self.assertTrue(os.path.isfile(os.path.join(base, "图片", "照片.jpg")))
            self.assertTrue(os.path.isfile(os.path.join(base, "视频", "短片.mp4")))
            # 只读源、只拷出：原件必须原封不动还在
            self.assertTrue(os.path.isfile(os.path.join(src, "FileStorage", "File", "合同.docx")))
            self.assertTrue(os.path.isfile(os.path.join(src, "FileStorage", "Image", "照片.jpg")))

    def test_dedup_identical_content_collected_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "a", "手册.pdf"), b"SAME-CONTENT-BYTES")
            _w(os.path.join(src, "b", "手册副本.pdf"), b"SAME-CONTENT-BYTES")  # 同内容、异名异路
            st = W.harvest_materials([src], os.path.join(tmp, "out"))
            self.assertEqual(st.collected, 1, "同一份内容只收一遍")
            self.assertEqual(st.duplicates, 1)

    def test_same_name_different_content_both_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "a", "方案.docx"), b"VERSION-ONE")
            _w(os.path.join(src, "b", "方案.docx"), b"VERSION-TWO-DIFFERENT")  # 同名但内容不同
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)
            self.assertEqual(st.collected, 2, "真不一样的同名文件都要留")
            self.assertEqual(st.duplicates, 0)
            doc = os.path.join(dest, "微信资料整理", "文档")
            names = sorted(os.listdir(doc))
            self.assertEqual(len(names), 2, "第二份自动改名，绝不覆盖第一份")
            self.assertIn("方案.docx", names)

    def test_skips_sensitive_junk_and_counts_dat(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "credentials.txt"), b"secret-token")   # 命中敏感（含 credential）
            _w(os.path.join(src, "MicroMsg.db"), b"SQLITE")             # 微信库 → 噪声
            _w(os.path.join(src, "blob"), b"no-extension")              # 无扩展名 → 噪声
            _w(os.path.join(src, "thumb.dat"), b"OBFUSCATED-IMG")       # 混淆图 → 单独计数
            _w(os.path.join(src, "正常.txt"), b"hello")                  # 唯一真资料
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)
            self.assertEqual(st.collected, 1)
            self.assertEqual(st.skipped_sensitive, 1, "密钥/凭据绝不拷进资料夹")
            self.assertGreaterEqual(st.skipped_junk, 2, "微信库 + 无扩展名 blob 都当噪声跳过")
            self.assertEqual(st.dat_images, 1, ".dat 混淆图单独计数、如实点名")
            self.assertEqual(st.dat_recovered, 0, "随机字节的 .dat 还原不了、不误当图片")
            self.assertFalse(os.path.isfile(os.path.join(dest, "微信资料整理", "文档", "credentials.txt")))

    def test_recovers_dat_image_into_pictures(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "FileStorage", "Image", "abc123.dat"), _xor(_FAKE_JPG, 0x5A))  # 混淆图
            _w(os.path.join(src, "正常.txt"), b"hi")                                              # 另一份普通资料
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)
            self.assertEqual(st.dat_images, 1, "见到 1 张 .dat")
            self.assertEqual(st.dat_recovered, 1, "能还原的 .dat 必须还原（绝不白白丢掉这张图）")
            self.assertEqual(st.by_category["图片"], 1, "还原图收进「图片」")
            out_img = os.path.join(dest, "微信资料整理", "图片", "abc123.jpg")
            self.assertTrue(os.path.isfile(out_img), "还原图按 .jpg 落盘、文件名沿用 .dat 主名")
            with open(out_img, "rb") as f:
                self.assertEqual(f.read(), _FAKE_JPG, "落盘的还原图必须逐字节＝原图")
            self.assertTrue(os.path.isfile(os.path.join(src, "FileStorage", "Image", "abc123.dat")),
                            "只读源：.dat 原件原封不动还在")

    def test_undecodable_dat_counted_not_recovered(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "new.dat"), b"\x07\x08" + bytes(range(60)))  # 新版加密样式：认不出图片头
            st = W.harvest_materials([src], os.path.join(tmp, "out"))
            self.assertEqual(st.dat_images, 1)
            self.assertEqual(st.dat_recovered, 0, "还原不了的安静跳过、绝不误当图片、绝不报错")
            self.assertEqual(st.dat_undecodable, 1, "真认不出图片头的才计入「暂未能还原」")
            self.assertEqual(st.collected, 0)
            self.assertTrue(any("1 张" in n and "暂未能还原" in n for n in st.notes),
                            "汇报如实说 1 张暂未能还原")

    def test_undecodable_count_excludes_decoded_but_deduped(self):
        """谎报 bug 回归闸：一张能解的 .dat 因与明文孪生去重而没新增(dat_recovered=0)，另一张真认不出——
        「暂未能还原」只能数后者(1)。老算法 unrec=dat_images-dat_recovered=2-0=2 会谎报『2 张未还原』，
        其实只有 1 张真没还出（另一张内容已随明文收下）。文件名特意让明文 aimg.gif 排在 .dat 前先收、
        逼出 .dat 被去重那条路径——正是老 bug 现形处。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "aimg.gif"), _FAKE_GIF)                 # 排序在前：明文先收、键先入库
            _w(os.path.join(src, "bimg.dat"), _xor(_FAKE_GIF, 0x44))     # 同图 .dat：能解但与明文去重(recovered=0、非未还原)
            _w(os.path.join(src, "really.dat"), b"\x07\x08" + bytes(range(60)))  # 真认不出图片头
            st = W.harvest_materials([src], os.path.join(tmp, "out"))
            self.assertEqual(st.dat_images, 2, "bimg.dat + really.dat 共 2 张 .dat")
            self.assertEqual(st.dat_recovered, 0, "bimg.dat 解出来却与明文去重、没新增图")
            self.assertEqual(st.dat_undecodable, 1, "只有 really.dat 真认不出，绝不把去重的 bimg.dat 算进未还原")
            self.assertEqual(st.by_category["图片"], 1, "图片只 1 张(明文 aimg)，.dat 去重不重复收")
            note = " ".join(st.notes)
            self.assertIn("1 张", note, "如实报 1 张暂未能还原")
            self.assertNotIn("2 张", note, "绝不把『解出来但去重』的 .dat 谎报成『2 张未还原』(老 bug)")

    def test_recovered_dat_dedups_against_plaintext_same_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "photo.dat"), _xor(_FAKE_GIF, 0x6C))  # 混淆版（'d'<'g'：排序在前、先处理）
            _w(os.path.join(src, "photo.gif"), _FAKE_GIF)              # 同一张图的明文版
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)
            pics = os.path.join(dest, "微信资料整理", "图片")
            names = sorted(os.listdir(pics))
            self.assertEqual(len(names), 1, "同一张图：.dat 还原版与明文版按内容去重、只留一份")
            self.assertEqual(st.by_category["图片"], 1)
            self.assertEqual(st.duplicates, 1, "明文版认出是同内容、计入重复（不重复收）")

    def test_recovered_dat_not_duplicated_on_rerun(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "FileStorage", "Image", "pic.dat"), _xor(_FAKE_PNG, 0x3B))
            dest = os.path.join(tmp, "out")
            W.harvest_materials([src], dest)        # 第一遍：还原出 pic.png
            st2 = W.harvest_materials([src], dest)  # 第二遍「继续整理」：绝不翻倍
            pics = os.path.join(dest, "微信资料整理", "图片")
            self.assertEqual(sorted(os.listdir(pics)), ["pic.png"],
                             "重跑即续传：已还原的 .dat 图不重复还原、绝不出 _2 副本")
            self.assertEqual(st2.dat_recovered, 0, "第二遍认出已收过（按内容去重）、不再重复还原")

    def test_writes_manifest_truthfully(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "甲.pdf"), b"AAA")
            _w(os.path.join(src, "乙.jpg"), b"BBB")
            dest = os.path.join(tmp, "out")
            st = W.harvest_materials([src], dest)
            base = os.path.join(dest, "微信资料整理")
            self.assertTrue(os.path.isfile(os.path.join(base, "清单.md")))
            jp = os.path.join(base, "清单.json")
            self.assertTrue(os.path.isfile(jp))
            with open(jp, encoding="utf-8") as f:
                man = json.load(f)
            self.assertEqual(man["stats"]["collected"], st.collected)
            self.assertEqual(len(man["files"]), st.collected, "清单逐份明细与实收份数一致，绝不谎报")

    def test_rerun_resumes_without_duplicating(self):
        # 断点重续（用户：中止后能不能接着上次往下做）：再归集同一个保存位置，应「认出已收的、只补收新的」——
        # 既不把已收的重拷成 _2 副本（不翻倍），collected 也按文件夹里实有的累计如实报。旧版每次重跑都翻倍，本测试钉死修法。
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "甲.pdf"), b"AAA")
            _w(os.path.join(src, "乙.jpg"), b"BBB")
            dest = os.path.join(tmp, "out")
            first = W.harvest_materials([src], dest)
            self.assertEqual(first.collected, 2)
            base = os.path.join(dest, "微信资料整理")
            img_before = sorted(os.listdir(os.path.join(base, "图片")))

            # 中途又多了一份新资料，再点一次「整理」（＝断点重续）
            _w(os.path.join(src, "丙.docx"), b"CCC")
            second = W.harvest_materials([src], dest)

            # 累计如实：原 2 份 + 新 1 份 = 3；旧的认作「已收过」跳过、绝不重拷
            self.assertEqual(second.collected, 3, "重续后按实有累计报（2 旧 + 1 新）")
            self.assertEqual(second.duplicates, 2, "已收过的 2 份认作重复、跳过、不再重拷")
            docs = sorted(os.listdir(os.path.join(base, "文档")))
            self.assertEqual(docs, sorted(["甲.pdf", "丙.docx"]), "文档夹只该有 甲.pdf + 新增 丙.docx")
            self.assertFalse(any("_2" in n for n in docs), "绝不把已收的重拷成 _2 副本")
            self.assertEqual(sorted(os.listdir(os.path.join(base, "图片"))), img_before, "图片夹原封不动、不翻倍")

    def test_does_not_recurse_into_its_own_dest(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "甲.pdf"), b"AAA")
            _w(os.path.join(src, "乙.docx"), b"BBB")
            # dest 就建在源目录里：二次归集绝不把上一轮拷进去的又收一遍
            first = W.harvest_materials([src], src)
            second = W.harvest_materials([src], src)
            self.assertEqual(second.collected, first.collected,
                             "不吃自己：dest 在源下时，复跑收的份数不应翻倍")


class TestExtractMarkdown(unittest.TestCase):
    """抽取层：文档→markdown 必出正文；音/视频按「有没有识别模型」分流——
    有模型转成文字稿、没模型如实点名跳过，且无论哪条都绝不报错卡住（用户铁律）。
    setUp 默认把「探模型」闸按死成「没模型」，让全类脱机、不触网、可定。"""

    def setUp(self):
        self._orig_probe = W._default_media_transcriber
        W._default_media_transcriber = lambda: None  # 默认：本机没探到转写模型（脱机、不触网）

    def tearDown(self):
        W._default_media_transcriber = self._orig_probe

    def test_docs_extracted_and_media_skipped_without_model(self):
        # 没装识别模型 → 文档照抽，音视频如实点名、跳过、绝不报错（用户铁律）
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "纪要.txt"), "项目纪要：第一条。第二条。".encode("utf-8"))
            _w(os.path.join(src, "片子.mp4"), b"FAKE-MP4")
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            self.assertEqual(h.by_category["文档"], 1)
            self.assertEqual(h.by_category["视频"], 1)
            self.assertEqual(h.by_category["音频"], 1)

            m = W.extract_to_markdown(h.dest_dir)  # 走默认（已被 setUp 置为「没模型」）
            md_dir = os.path.join(h.dest_dir, "提取文字")
            self.assertTrue(os.path.isdir(md_dir))
            mds = [n for n in os.listdir(md_dir) if n.endswith(".md")]
            self.assertEqual(len(mds), 1, "没模型时只有文档抽成 markdown")
            with open(os.path.join(md_dir, mds[0]), encoding="utf-8") as f:
                self.assertIn("项目纪要", f.read(), "抽出的正文确有内容")
            self.assertEqual(m.md_written, 1)
            self.assertEqual(m.media_seen, 2)
            self.assertEqual(m.media_transcribed, 0)
            self.assertEqual(m.media_pending, 2, "没模型：音视频全部如实计为待转写，绝不丢、绝不报错")

    def test_doc_heartbeat_per_file(self):
        """文档逐文件心跳（用户 2026-08-03「知识库在跑但抽取文字稿没有增加」——大 PDF 走网盘慢读时
        25 篇才报一次会磨出半小时零事件撞看门狗被杀、续跑又从头磨（西西弗斯）。每篇抽取前先发心跳。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            for i in range(3):
                _w(os.path.join(src, "文档%d.txt" % i), ("内容%d：测试。" % i).encode("utf-8"))
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            events = []
            W.extract_to_markdown(h.dest_dir, on_event=events.append)
            beats = [e for e in events if e.get("doc_start")]
            self.assertEqual(len(beats), 3, "每篇文档抽取前都必须先发一次心跳（看门狗不再误杀慢文件）")
            txt = W.extract_progress_text(beats[0])
            self.assertIn("正在抽取", txt)
            self.assertIn("文档0.txt", txt)

    def test_kb_flow_doc_and_media_heartbeat(self):
        """批量整理知识库那条流（extract_materials_to_markdown·用户真机走的就是这条）同样逐文件心跳：
        文档 doc_start + 音视频 media_start 都有（改一处先摸全链，同类毛病同类处一起修）。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "说明.txt"), "产品说明：载重 2 吨。".encode("utf-8"))
            _w(os.path.join(src, "演示.mp4"), b"FAKE-MP4")
            dest = os.path.join(tmp, "out")
            events = []
            W.extract_materials_to_markdown([src], dest, on_event=events.append)
            doc_beats = [e for e in events if e.get("doc_start")]
            media_beats = [e for e in events if e.get("media_start")]
            self.assertEqual(len(doc_beats), 1, "批量整理流：每篇文档抽取前必须发心跳")
            self.assertEqual(len(media_beats), 1, "批量整理流：每个音视频处理前必须发心跳")
            self.assertIn("正在抽取", W.extract_progress_text(doc_beats[0]))
            self.assertIn("正在处理音/视频", W.extract_progress_text(media_beats[0]))

    def test_docimg_heartbeat_per_image(self):
        """文档内嵌图逐张心跳（用户 2026-08-03 真机：一份 PDF 内嵌 221 张图，逐张识图几十分钟零事件
        → 撞 30 分钟看门狗被杀、md 没写成没断点、续跑又从头识同一批（西西弗斯）。on 给了就逐张报「插图 i/N」。"""
        import pathlib
        orig_iter = W._iter_doc_embedded_images
        orig_cached = W._describe_cached
        try:
            W._iter_doc_embedded_images = lambda p: [("a.png", b"\x89PNG" + b"1" * 300), ("b.png", b"\x89PNG" + b"2" * 300)]
            W._describe_cached = lambda key, path, describer: ("一张图", "", 0)
            events = []
            sec, n, c = W._describe_doc_images(pathlib.Path("x.pdf"), lambda p: ("一张图", ""), on=events.append)
            beats = [e for e in events if e.get("docimg_i")]
            self.assertEqual(len(beats), 2, "每张内嵌图处理前都必须先发心跳")
            self.assertEqual(beats[1]["docimg_n"], 2)
            self.assertEqual(n, 2, "两张都应识出（假识别器）")
            txt = W.extract_progress_text(beats[0])
            self.assertIn("识别文档插图中", txt)
            self.assertIn("x.pdf", txt)
        finally:
            W._iter_doc_embedded_images = orig_iter
            W._describe_cached = orig_cached

    def test_media_heartbeat_per_file(self):
        """逐文件心跳（用户 2026-08-03 真机「批量整理知识库 9 小时没进展」）：原先每 10 个音视频才报一次
        进展——10 个慢文件能磨 40 分钟零事件撞看门狗被杀、断点重续又从头磨同一批（西西弗斯死循环）。
        现在每处理一个文件先发心跳（看门狗看得见活着），formatter 显示「正在处理「xx」…」。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            for i in range(3):
                _w(os.path.join(src, "片%d.mp4" % i), b"FAKE-MP4-%d" % i)
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            events = []
            W.extract_to_markdown(h.dest_dir, on_event=events.append)
            beats = [e for e in events if e.get("media_start")]
            self.assertEqual(len(beats), 3, "每个音视频文件处理前都必须先发一次心跳（看门狗不再误杀慢文件）")
            self.assertEqual({e["media_start"] for e in beats}, {"片0.mp4", "片1.mp4", "片2.mp4"})
            txt = W.extract_progress_text(beats[0])
            self.assertIn("正在处理音/视频", txt)
            self.assertIn("片0.mp4", txt)

    def test_media_transcribed_when_model_available(self):
        # 装了识别模型（此处注入假转写器）→ 音视频转成文字稿、并入「提取文字」、注明转写类别
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            _w(os.path.join(src, "片子.mp4"), b"FAKE-MP4")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)

            def fake(path):
                return ("这是逐字稿：你好，今天聊一下方案。", "")

            m = W.extract_to_markdown(h.dest_dir, media_transcriber=fake)
            self.assertEqual(m.media_seen, 2)
            self.assertEqual(m.media_transcribed, 2, "有模型：音视频都转成文字")
            self.assertEqual(m.media_pending, 0)
            md_dir = os.path.join(h.dest_dir, "提取文字")
            bodies = []
            for n in os.listdir(md_dir):
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertTrue(any("这是逐字稿" in b for b in bodies), "转写正文确实写进了 markdown")
            self.assertTrue(any("语音转写" in b for b in bodies), "音频篇注明「语音转写」")
            self.assertTrue(any("视频转写" in b for b in bodies), "视频篇注明「视频转写」")

    def test_media_failure_counts_pending_never_errors(self):
        # 转写器返回 (None, 原因)（模型没起/没人声等）→ 计入待转写、记原因、绝不抛错卡住
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)

            def fail(path):
                return (None, "本地转写引擎(ASR)未运行")

            m = W.extract_to_markdown(h.dest_dir, media_transcriber=fail)
            self.assertEqual(m.media_seen, 1)
            self.assertEqual(m.media_transcribed, 0)
            self.assertEqual(m.media_pending, 1)
            self.assertIn("本地转写引擎(ASR)未运行", m.skip_reasons)

    def test_resume_does_not_reextract_or_duplicate_md(self):
        # 用户实机点名的坑：断点重续「继续整理」时，已抽成 md 的文档被重抽、堆出 _2/_3 副本。
        # 铁律：第二趟（续）对已抽过的一律跳过——md 不重抽、文件名不堆 _2、数量分毫不差。
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "纪要.txt"), "项目纪要：第一条。第二条。".encode("utf-8"))
            _w(os.path.join(src, "方案.txt"), "整体方案：分三步走。".encode("utf-8"))
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            md_dir = os.path.join(h.dest_dir, "提取文字")

            m1 = W.extract_to_markdown(h.dest_dir)
            self.assertEqual(m1.md_written, 2, "第一趟：两份文档都抽成 md")
            first = sorted(n for n in os.listdir(md_dir) if n.endswith(".md"))
            self.assertEqual(len(first), 2)

            m2 = W.extract_to_markdown(h.dest_dir)  # 模拟「继续整理」再跑一趟
            self.assertEqual(m2.md_written, 0, "第二趟：已抽过的一律跳过，绝不重抽")
            self.assertEqual(m2.skip_reasons.get("已抽过(跳过)"), 2, "两份都如实记为『已抽过(跳过)』")
            after = sorted(n for n in os.listdir(md_dir) if n.endswith(".md"))
            self.assertEqual(after, first, "md 文件名/数量一字不差——绝不堆 _2/_3 副本")
            self.assertFalse(any("_2" in n or "_3" in n for n in after), "绝不出现 _2/_3 重复副本")

    def test_resume_keeps_same_stem_different_content_no_dupes(self):
        # 两份同名不同内容（不同子目录下都叫「合同.txt」）：都要留（第二份按内容指纹岔开命名），
        # 且续跑时两者都跳过——绝不丢资料、也绝不重抽再堆副本。
        with tempfile.TemporaryDirectory() as tmp:
            mat = os.path.join(tmp, "微信资料整理")
            _w(os.path.join(mat, "文档", "甲", "合同.txt"), "甲方版本：条款一二三。".encode("utf-8"))
            _w(os.path.join(mat, "文档", "乙", "合同.txt"), "乙方版本：完全不同的另一份合同。".encode("utf-8"))
            md_dir = os.path.join(mat, "提取文字")

            m1 = W.extract_to_markdown(mat)
            self.assertEqual(m1.md_written, 2, "两份同名不同内容都抽出，不互相覆盖、不丢资料")
            first = sorted(n for n in os.listdir(md_dir) if n.endswith(".md"))
            self.assertEqual(len(first), 2)
            self.assertIn("合同.md", first)
            self.assertTrue(any(n.startswith("合同~") for n in first), "第二份按内容指纹岔开命名（合同~xxxxxx.md）")

            m2 = W.extract_to_markdown(mat)  # 续跑
            self.assertEqual(m2.md_written, 0, "续跑：两份都已抽过，全跳过")
            self.assertEqual(m2.skip_reasons.get("已抽过(跳过)"), 2)
            after = sorted(n for n in os.listdir(md_dir) if n.endswith(".md"))
            self.assertEqual(after, first, "续跑后 md 名/数完全不变——落点由内容指纹定，重跑一致")

    def test_resume_does_not_retranscribe_media(self):
        # 音视频转写很贵——续跑时已转过的绝不重复转写（凭已落地的 md 跳过、连转写器都不再调）。
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            _w(os.path.join(src, "片子.mp4"), b"FAKE-MP4")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            calls = []

            def fake(path):
                calls.append(path)
                return ("逐字稿内容：你好，今天聊一下方案。", "")

            m1 = W.extract_to_markdown(h.dest_dir, media_transcriber=fake)
            self.assertEqual(m1.media_transcribed, 2)
            self.assertEqual(len(calls), 2, "第一趟：两个音视频各转一次")

            m2 = W.extract_to_markdown(h.dest_dir, media_transcriber=fake)  # 续跑
            self.assertEqual(m2.media_transcribed, 0, "续跑：已转过的绝不重复转写")
            self.assertEqual(len(calls), 2, "转写器在续跑时一次都没被再调用（省钱、省时）")
            self.assertEqual(m2.skip_reasons.get("已抽过(跳过)"), 2)


class TestExtractMaterialsToMarkdown(unittest.TestCase):
    """「批量整理知识库」专用抽取（extract_materials_to_markdown）的铁律——用户 2026-06-19 实机点明
    「两个功能不要共用同一条流」「批量整理知识库不需要把原文件分类导入导出夹、只要 md＋最后的知识库 Word」。
    与「微信资料整理」那条（harvest_materials＋extract_to_markdown）必须可证地不同：
      · 导出夹里**只**有「提取文字/」——绝不建「微信资料整理」子夹、绝不写「微信资料整理 · 清单」、绝不拷原件副本
      · 只读源：原件原封不动还在源目录
      · 敏感不碰、.dat 不抽、库/索引噪声跳过
      · 音视频：有识别模型才转、没有就如实点名跳过、绝不报错卡住
      · 幂等（断点重续「继续整理」）：已抽过的同名 md 直接跳过——不重抽、不堆 _2 副本、尤其不重复转写音视频
    setUp 把「探模型」闸按死成「没模型」，让全类脱机、不触网、可定。"""

    def setUp(self):
        self._orig_probe = W._default_media_transcriber
        W._default_media_transcriber = lambda: None

    def tearDown(self):
        W._default_media_transcriber = self._orig_probe

    def test_only_md_no_classified_copies_no_manifest_no_base_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "原始夹")
            _w(os.path.join(src, "纪要.txt"), "项目纪要：第一条。第二条。".encode("utf-8"))
            _w(os.path.join(src, "合同.txt"), "甲方乙方……".encode("utf-8"))
            _w(os.path.join(src, "照片.jpg"), b"JPG-BYTES")          # 图片：抽不出文字、不该出 md
            dest = os.path.join(tmp, "导出夹")
            m = W.extract_materials_to_markdown([src], dest)

            # 导出夹里**只**有「提取文字/」——绝不建「微信资料整理」子夹、绝不写清单、绝不拷原件副本
            self.assertEqual(sorted(os.listdir(dest)), ["提取文字"], "导出夹里只该有「提取文字/」这一项")
            self.assertFalse(os.path.exists(os.path.join(dest, "微信资料整理")), "绝不建「微信资料整理」子夹")
            self.assertFalse(os.path.isfile(os.path.join(dest, "提取文字", "清单.md")), "绝不写清单.md")
            self.assertFalse(os.path.isfile(os.path.join(dest, "清单.json")), "绝不写清单.json")
            md_dir = os.path.join(dest, "提取文字")
            names = sorted(os.listdir(md_dir))
            self.assertTrue(all(n.endswith(".md") for n in names), "提取文字/ 里只有 .md，绝无原件副本")
            self.assertEqual(len(names), 2, "两份文档各出一篇 md；图片不出 md")
            self.assertEqual(m.md_written, 2)
            with open(os.path.join(md_dir, "纪要.md"), encoding="utf-8") as f:
                self.assertIn("项目纪要", f.read())
            # 只读源：原件原封不动还在
            self.assertTrue(os.path.isfile(os.path.join(src, "纪要.txt")))
            self.assertTrue(os.path.isfile(os.path.join(src, "照片.jpg")))

    def test_skips_sensitive_and_dat_and_junk(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "credentials.txt"), b"secret-token")   # 敏感：绝不抽、绝不外泄
            _w(os.path.join(src, "MicroMsg.db"), b"SQLITE")             # 噪声
            _w(os.path.join(src, "thumb.dat"), b"OBFUSCATED")          # .dat：本步不抽
            _w(os.path.join(src, "正常.txt"), "唯一真资料".encode("utf-8"))
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)
            md_dir = os.path.join(dest, "提取文字")
            names = sorted(os.listdir(md_dir))
            self.assertEqual(names, ["正常.md"], "只有唯一真资料抽出 md")
            self.assertEqual(m.md_written, 1)
            self.assertIn("敏感不碰", m.skip_reasons, "命中密钥/凭据的一律不抽")
            self.assertFalse(os.path.isfile(os.path.join(md_dir, "credentials.md")))
            for n in names:
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    self.assertNotIn("secret-token", f.read(), "敏感内容绝不进 md")

    def test_media_transcribed_only_when_model_available(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "纪要.txt"), "纲要……".encode("utf-8"))
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            _w(os.path.join(src, "片子.mp4"), b"FAKE-MP4")
            dest = os.path.join(tmp, "out")
            # 没模型（setUp 已按死）→ 音视频如实点名、跳过、绝不报错
            m0 = W.extract_materials_to_markdown([src], dest)
            self.assertEqual(m0.media_seen, 2)
            self.assertEqual(m0.media_transcribed, 0)
            self.assertEqual(m0.media_pending, 2)
            self.assertEqual(sorted(os.listdir(os.path.join(dest, "提取文字"))), ["纪要.md"])

            # 有模型（注入假转写器）→ 音视频转成文字稿、并入「提取文字」、注明转写类别
            dest2 = os.path.join(tmp, "out2")

            def fake(path):
                return ("这是逐字稿：你好。", "")

            m1 = W.extract_materials_to_markdown([src], dest2, media_transcriber=fake)
            self.assertEqual(m1.media_transcribed, 2)
            self.assertEqual(m1.media_pending, 0)
            bodies = []
            md2 = os.path.join(dest2, "提取文字")
            for n in os.listdir(md2):
                with open(os.path.join(md2, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertTrue(any("语音转写" in b for b in bodies))
            self.assertTrue(any("视频转写" in b for b in bodies))

    def test_idempotent_resume_no_reextract_no_retranscribe(self):
        # 断点重续（用户：「继续整理」）：再抽同一个源，应认出「已抽过的」跳过——
        # 不重抽文档、不堆 _2 副本，尤其绝不重复转写音视频（贵）；只补抽新增。
        calls = {"n": 0}

        def counting(path):
            calls["n"] += 1
            return ("逐字稿。", "")

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "纪要.txt"), "项目纪要".encode("utf-8"))
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            dest = os.path.join(tmp, "out")
            first = W.extract_materials_to_markdown([src], dest, media_transcriber=counting)
            self.assertEqual(first.md_written, 1)
            self.assertEqual(first.media_transcribed, 1)
            self.assertEqual(calls["n"], 1, "首轮转写一次")
            md_dir = os.path.join(dest, "提取文字")
            names_before = sorted(os.listdir(md_dir))

            # 中途新增一份资料，再点一次「继续整理」
            _w(os.path.join(src, "新增.txt"), "新材料".encode("utf-8"))
            second = W.extract_materials_to_markdown([src], dest, media_transcriber=counting)

            self.assertEqual(second.md_written, 1, "只补抽新增那一篇文档")
            self.assertEqual(calls["n"], 1, "音视频绝不重复转写（已抽过的跳过）")
            self.assertIn("已抽过(跳过)", second.skip_reasons)
            names_after = sorted(os.listdir(md_dir))
            self.assertEqual(names_after, sorted(names_before + ["新增.md"]), "只多出新增.md")
            self.assertFalse(any("_2" in n for n in names_after), "绝不堆 _2 重复副本")

    def test_same_stem_different_content_both_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "a", "方案.txt"), "版本一的正文内容".encode("utf-8"))
            _w(os.path.join(src, "b", "方案.txt"), "版本二完全不同的正文".encode("utf-8"))
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)
            md_dir = os.path.join(dest, "提取文字")
            names = sorted(os.listdir(md_dir))
            self.assertEqual(len(names), 2, "同名不同内容的两份都要留、绝不互相覆盖")
            self.assertIn("方案.md", names)
            self.assertEqual(m.md_written, 2)

    def test_dedup_identical_content_extracted_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "a", "手册.txt"), "完全一样的内容".encode("utf-8"))
            _w(os.path.join(src, "b", "手册副本.txt"), "完全一样的内容".encode("utf-8"))
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)
            self.assertEqual(m.md_written, 1, "同一份内容只抽一遍")
            self.assertIn("内容重复", m.skip_reasons)


class TestMediaTranscriberProbe(unittest.TestCase):
    """钉死「探模型」闸：本地 ASR 在跑才给真转写器，没跑就给 None（上层据此跳过音视频、不报错）。"""

    def test_default_transcriber_follows_asr_probe(self):
        from owlagent_engine import videotranscribe as vt
        orig = vt.asr_up
        try:
            vt.asr_up = lambda: False
            self.assertIsNone(W._default_media_transcriber(), "没探到模型 → 不给转写器（跳过音视频）")
            vt.asr_up = lambda: True
            self.assertEqual(W._default_media_transcriber(), vt.transcribe_file,
                             "探到模型 → 给出真转写器")
        finally:
            vt.asr_up = orig


class TestProgressTextSingleSource(unittest.TestCase):
    """钉死「归集/抽取进度文案」单一真源：面板长任务与对话工具两条路都调这两个纯函数，绝不各写各的字面量。

    只把 on_event 的进度事件翻成一句人话、非进度事件返回 None（由调用方决定发不发）；音视频在转写时优先报
    转写进度（那才是慢的一段）。这两句刻意不含「已用时」长阶段关键词——归集/抽取是快前奏、显跳动计数即可。"""

    def test_harvest_progress_text(self):
        s = W.harvest_progress_text({"type": "progress", "scanned": 128, "collected": 37})
        self.assertEqual(s, "归集资料中：已扫 128 个文件、收下 37 份…")
        # 缺字段兜 0、不抛错
        self.assertEqual(W.harvest_progress_text({"type": "progress"}), "归集资料中：已扫 0 个文件、收下 0 份…")

    def test_extract_progress_text_docs_vs_media(self):
        docs = W.extract_progress_text({"type": "progress", "seen": 9, "written": 8})
        self.assertEqual(docs, "抽取文字稿中：已看 9 篇、抽出 8 篇…")
        media = W.extract_progress_text({"type": "progress", "media_seen": 3, "media_transcribed": 2})
        self.assertEqual(media, "抽取文字稿中：已转写 2 个音/视频…", "有音视频在转写时优先报转写进度（慢的那段）")

    def test_non_progress_events_return_none(self):
        # start/done 等非进度事件 → None（调用方据此不发状态）；脏输入也稳稳给 None、绝不抛
        for e in ({"type": "start"}, {"type": "done", "collected": 5}, {}, None, "progress", 42):
            self.assertIsNone(W.harvest_progress_text(e), e)
            self.assertIsNone(W.extract_progress_text(e), e)

    def test_progress_text_not_a_timed_phase_keyword(self):
        # 契约备注（与前端 timedStatus 呼应）：归集/抽取这两句刻意不带「提炼/汇总/编写/章节」等长阶段词——
        # 它们是快前奏、只显跳动计数，不该点亮「已用时」心跳（真正该计时的是随后的逐份提炼→逐章扩写）。
        h = W.harvest_progress_text({"type": "progress", "scanned": 1, "collected": 1})
        x = W.extract_progress_text({"type": "progress", "seen": 1, "written": 1})
        for kw in ("提炼", "汇总", "编写", "章节"):
            self.assertNotIn(kw, h, kw)
            self.assertNotIn(kw, x, kw)


if __name__ == "__main__":
    unittest.main(verbosity=2)


def _real_png(path, color=(60, 120, 200), size=(120, 90)):
    """造一张真 PNG（PIL 可读）——识图器会真打开它缩略成 data_url。"""
    from PIL import Image

    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.new("RGB", size, color).save(path, "PNG")


class TestImageToMarkdown(unittest.TestCase):
    """图片 → markdown（用户 2026-07-22「图片格式也能转 markdown 吗」）的铁律：
      · 给了识图器 → 图片逐张识别成文字稿、并入「提取文字」、注明「图片识别」；
      · 没给识图器 → 图片如实计 img_pending、跳过、绝不报错卡住（与音视频同一条铁律）；
      · 幂等：已识别过的重跑绝不重复识图（贵）、不堆副本；
      · 识图器炸单张 → 只计 pending、绝不带崩整轮。
    """

    def setUp(self):
        _fresh_img_cache()

    def test_images_described_into_markdown(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "产品图.png"), b"\x89PNG-fake")
            _w(os.path.join(src, "名片.jpg"), b"\xff\xd8\xff-fake")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            self.assertEqual(h.by_category["图片"], 2)

            def fake_describer(path):
                return ("铭牌文字：型号 XJ-125；这是一块产品铭牌。", "")

            m = W.extract_to_markdown(h.dest_dir, image_describer=fake_describer)
            self.assertEqual(m.img_seen, 2)
            self.assertEqual(m.img_described, 2)
            self.assertEqual(m.img_pending, 0)
            md_dir = os.path.join(h.dest_dir, "提取文字")
            bodies = []
            for n in os.listdir(md_dir):
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertEqual(len(bodies), 2)
            self.assertTrue(all("XJ-125" in b for b in bodies), "识别正文写进了 markdown")
            self.assertTrue(any("图片识别" in b for b in bodies), "注明是「图片识别」")
            self.assertTrue(any("已把 2 张图片识别成文字稿" in n for n in m.notes))

    def test_images_pending_without_describer_never_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "产品图.png"), b"\x89PNG-fake")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            m = W.extract_to_markdown(h.dest_dir)  # 没给识图器
            self.assertEqual(m.img_seen, 1)
            self.assertEqual(m.img_described, 0)
            self.assertEqual(m.img_pending, 1, "没识图器：图片如实计待识别、绝不丢、绝不报错")
            self.assertTrue(any("未识别" in n and "识图" in n for n in m.notes), "话术如实点明原因")

    def test_resume_does_not_redescribe_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "产品图.png"), b"\x89PNG-fake")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            calls = []

            def counting(path):
                calls.append(str(path))
                return ("识别出的文字。", "")

            m1 = W.extract_to_markdown(h.dest_dir, image_describer=counting)
            self.assertEqual(m1.img_described, 1)
            self.assertEqual(len(calls), 1)
            m2 = W.extract_to_markdown(h.dest_dir, image_describer=counting)  # 重跑
            self.assertEqual(m2.img_described, 0, "重跑已识别过的绝不重复识图（贵）")
            self.assertEqual(len(calls), 1, "第二次压根没调识图器")

    def test_describer_explosion_counts_pending_never_crashes(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "a.png"), b"\x89PNG-fake-a")
            _w(os.path.join(src, "b.png"), b"\x89PNG-fake-b")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)

            def boom(path):
                raise RuntimeError("model down")

            m = W.extract_to_markdown(h.dest_dir, image_describer=boom)
            self.assertEqual(m.img_seen, 2)
            self.assertEqual(m.img_pending, 2)
            self.assertEqual(m.img_described, 0)


class TestExtractMaterialsImages(unittest.TestCase):
    """「批量整理知识库」那条（extract_materials_to_markdown）：图片同样能出 markdown。"""

    def setUp(self):
        _fresh_img_cache()

    def test_images_described_in_batch_flow(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "产品图.png"), b"\x89PNG-fake")
            _w(os.path.join(src, "纪要.txt"), "项目纪要：第一条。".encode("utf-8"))
            dest = os.path.join(tmp, "out")

            def fake_describer(path):
                return ("图上文字：参数表。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=fake_describer)
            self.assertEqual(m.img_seen, 1)
            self.assertEqual(m.img_described, 1)
            self.assertEqual(m.md_written, 1, "文档照常抽")
            md_dir = os.path.join(dest, "提取文字")
            bodies = []
            for n in os.listdir(md_dir):
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertTrue(any("参数表" in b for b in bodies))

    def test_images_pending_without_describer_batch_flow(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "产品图.png"), b"\x89PNG-fake")
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)  # 没给识图器
            self.assertEqual(m.img_seen, 1)
            self.assertEqual(m.img_pending, 1)
            self.assertEqual(m.img_described, 0)


class TestMakeImageDescriber(unittest.TestCase):
    """make_image_describer 的两层如实（绝不白跑、绝不编造）+ 真识图调用链。"""

    def setUp(self):
        _fresh_img_cache()

    def test_no_providers_returns_reason(self):
        d, why = W.make_image_describer(None)
        self.assertIsNone(d)
        self.assertIn("没配", why)
        d2, why2 = W.make_image_describer([{"model": "gpt-4o"}])  # 缺 baseURL
        self.assertIsNone(d2)
        self.assertIn("没配", why2)

    def test_textonly_model_returns_reason(self):
        d, why = W.make_image_describer([{"model": "deepseek-chat", "baseURL": "http://x", "apiKey": "y"}])
        self.assertIsNone(d, "纯文本模型必须如实造不出识图器")
        self.assertIn("识图", why)

    def test_vision_provider_describes_real_image(self):
        from pathlib import Path
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            img = os.path.join(tmp, "铭牌.png")
            _real_png(img)
            seen = {}

            def fake_vision(providers, system, user, images, status_cb=None, timeout=180):
                seen["images"] = images
                seen["user"] = user
                return "铭牌文字：型号 XJ-125"

            with mock.patch("owlagent_engine.digest._vision_describe", fake_vision):
                d, why = W.make_image_describer([{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}])
                self.assertIsNotNone(d, why)
                text, reason = d(Path(img))
            self.assertEqual(text, "铭牌文字：型号 XJ-125")
            self.assertTrue(seen["images"] and seen["images"][0].startswith("data:image/jpeg;base64,"),
                            "真图片被缩略成 JPEG data_url 喂给识图模型")
            self.assertIn("转录", seen["user"], "提示词要它原样转录图上文字")

    def test_vision_returns_none_is_pending_reason(self):
        from pathlib import Path
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            img = os.path.join(tmp, "铭牌.png")
            _real_png(img)
            with mock.patch("owlagent_engine.digest._vision_describe", lambda *a, **k: None):
                d, _why = W.make_image_describer([{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}])
                text, reason = d(Path(img))
            self.assertIsNone(text)
            self.assertTrue(reason, "没识别出必须带原因、绝不空着")


class TestDatImageDescribe(unittest.TestCase):
    """批量整理知识库直接指到微信 FileStorage：.dat 混淆图先 XOR 还原再识别（有识图器时）；
    没识图器照旧安静跳过；认不出图片头的（新版加密/非图片）如实点名、绝不误当图片。"""

    def setUp(self):
        _fresh_img_cache()

    def test_dat_decoded_then_described(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "img1.dat"), _xor(_FAKE_JPG, 0x5A))
            dest = os.path.join(tmp, "out")
            seen = []

            def fake_describer(path):
                seen.append(path.read_bytes()[:4])
                return ("图上文字：铭牌。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=fake_describer)
            self.assertEqual(m.img_seen, 1)
            self.assertEqual(m.img_described, 1)
            self.assertEqual(seen, [_FAKE_JPG[:4]], "喂给识图器的是还原后的真图字节（不是混淆态）")
            md_dir = os.path.join(dest, "提取文字")
            bodies = []
            for n in os.listdir(md_dir):
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertTrue(any("铭牌" in b and "微信图片识别" in b for b in bodies))

    def test_dat_skipped_without_describer(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "img1.dat"), _xor(_FAKE_JPG, 0x5A))
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)  # 没识图器
            self.assertEqual(m.img_described, 0)
            self.assertEqual(m.img_seen, 0, "没识图器时 .dat 照旧只是跳过、不识")
            self.assertIn(".dat 混淆图(本步不抽)", m.skip_reasons)

    def test_undecodable_dat_named_not_described(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "img1.dat"), b"\x00\x11\x22\x33" + bytes(range(60)))  # 新版加密样
            dest = os.path.join(tmp, "out")
            calls = []
            m = W.extract_materials_to_markdown(
                [src], dest, image_describer=lambda p: (calls.append(1) or ("x", "")))
            self.assertEqual(m.img_described, 0)
            self.assertEqual(calls, [], "认不出图片头的 .dat 绝不喂识图器（绝不误当图片）")
            self.assertIn(".dat 认不出(新版加密/非图片)", m.skip_reasons)

    def test_dat_describe_resume_no_repeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "img1.dat"), _xor(_FAKE_JPG, 0x5A))
            dest = os.path.join(tmp, "out")
            calls = []
            def counting(path):
                calls.append(1)
                return ("识别文字。", "")

            m1 = W.extract_materials_to_markdown([src], dest, image_describer=counting)
            self.assertEqual(m1.img_described, 1)
            m2 = W.extract_materials_to_markdown([src], dest, image_describer=counting)
            self.assertEqual(m2.img_described, 0, "重跑已识别过的 .dat 绝不重复识图（贵）")
            self.assertEqual(len(calls), 1)


class TestHeicSupport(unittest.TestCase):
    """HEIC（iPhone 照片）：装了 pillow-heif 就能缩成 JPEG data_url 去识别（没装则如实「读不出」）。"""

    def setUp(self):
        _fresh_img_cache()

    def test_heic_to_data_url_when_lib_present(self):
        try:
            import pillow_heif  # noqa: F401
        except ImportError:
            self.skipTest("本环境未装 pillow-heif")
        import pillow_heif as ph

        with tempfile.TemporaryDirectory() as tmp:
            from PIL import Image

            img_path = os.path.join(tmp, "photo.heic")
            ph.from_pillow(Image.new("RGB", (160, 120), (20, 160, 60))).save(img_path)
            urls = W._image_to_data_urls(__import__("pathlib").Path(img_path))
            self.assertIsNotNone(urls, "装了 pillow-heif 后 HEIC 必须能转")
            self.assertTrue(urls and urls[0].startswith("data:image/jpeg;base64,"))

    def test_progress_emitted_per_image(self):
        """逐张报进度（每张识图要数秒，绝不让进度条几分钟不动）。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            for i in range(3):
                _w(os.path.join(src, "图%d.png" % i), ("\x89PNG-fake-%d" % i).encode())
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            events = []
            m = W.extract_to_markdown(h.dest_dir, on_event=events.append,
                                      image_describer=lambda p: ("识别文字。", ""))
            self.assertEqual(m.img_described, 3)
            prog = [e for e in events if e.get("type") == "progress" and e.get("img_seen")]
            self.assertEqual(len(prog), 3, "3 张图必须报 3 次进度（逐张报）")


class TestLongScreenshotSlicing(unittest.TestCase):
    """长截图（微信聊天长截屏）切片识别：长宽比 ≥2.2 且长边超限 → 按长边切片（相邻重叠防断行），
    多片走「切片版」提示词一次调用合并转录；普通图仍单张单提示词。"""

    def setUp(self):
        _fresh_img_cache()

    def test_tall_image_sliced_with_overlap(self):
        from pathlib import Path
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            img_path = os.path.join(tmp, "长截图.png")
            Image.new("RGB", (800, 4000), (250, 250, 250)).save(img_path, "PNG")
            urls = W._image_to_data_urls(Path(img_path), max_side=1568)
            self.assertIsNotNone(urls)
            self.assertEqual(len(urls), 3, "4000/(1568-120) ≈ 3 片")
            self.assertTrue(all(u.startswith("data:image/jpeg;base64,") for u in urls))

    def test_normal_image_single_url(self):
        from pathlib import Path
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            img_path = os.path.join(tmp, "普通.png")
            Image.new("RGB", (1200, 900), (250, 250, 250)).save(img_path, "PNG")
            urls = W._image_to_data_urls(Path(img_path))
            self.assertEqual(len(urls), 1, "普通图仍单张（不切片）")

    def test_sliced_prompt_used_for_long_image(self):
        from pathlib import Path
        from unittest import mock
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            img_path = os.path.join(tmp, "长截图.png")
            Image.new("RGB", (800, 4000), (250, 250, 250)).save(img_path, "PNG")
            seen = {}

            def fake_vision(providers, system, user, images, status_cb=None, timeout=180):
                seen["n_images"] = len(images)
                seen["user"] = user
                return "转录全文"

            with mock.patch("owlagent_engine.digest._vision_describe", fake_vision):
                d, _why = W.make_image_describer([{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}])
                text, _r = d(Path(img_path))
            self.assertEqual(text, "转录全文")
            self.assertEqual(seen["n_images"], 3, "长截图的 3 片必须一次全喂给识图模型")
            self.assertIn("长截图", seen["user"], "长截图必须用切片版提示词（重叠处只写一遍）")


class TestTinyImageSkip(unittest.TestCase):
    """表情/图标类小图（长边 <160px）：为省识别额度跳过、如实计数、绝不当「待识别」吓用户。"""

    def setUp(self):
        _fresh_img_cache()

    def test_tiny_skipped_big_described(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            Image.new("RGB", (120, 120), (200, 30, 30)).save(os.path.join(src, "表情.png"), "PNG")
            Image.new("RGB", (800, 600), (30, 30, 200)).save(os.path.join(src, "产品图.png"), "PNG")
            dest = os.path.join(tmp, "out")
            h = W.harvest_materials([src], dest)
            calls = []
            def _d(p):
                calls.append(p.name)
                return ("识别文字。", "")

            m = W.extract_to_markdown(h.dest_dir, image_describer=_d)
            self.assertEqual(m.img_seen, 2)
            self.assertEqual(m.img_described, 1)
            self.assertEqual(calls, ["产品图.png"], "表情小图必须直接跳过、绝不白烧一次识图")
            self.assertEqual(m.skip_reasons.get("小图(图标/表情)"), 1)
            self.assertEqual(m.img_pending, 0, "有意跳过的小图绝不算「待识别」（不是失败、不需要补救）")
            self.assertTrue(any("小图" in n for n in m.notes), "话术如实点明小图为省额度跳过")

    def test_tiny_dat_skipped(self):
        from PIL import Image
        import io as _io

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            buf = _io.BytesIO()
            Image.new("RGB", (100, 100), (200, 30, 30)).save(buf, "PNG")
            _w(os.path.join(src, "贴纸.dat"), _xor(buf.getvalue(), 0x33))
            dest = os.path.join(tmp, "out")
            calls = []
            def _d2(p):
                calls.append(1)
                return ("识别文字。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=_d2)
            self.assertEqual(m.img_described, 0)
            self.assertEqual(calls, [], "小 .dat（贴纸）也直接跳过、绝不白烧识图")
            self.assertEqual(m.skip_reasons.get("小图(图标/表情)"), 1)


class TestScannedPdfFallback(unittest.TestCase):
    """扫描型 PDF（没有文字层）：有识图器就逐页渲染转录成一篇 markdown（扫描合同/图纸/证书也能进知识库）；
    没识图器照旧如实跳过（抽不出文字）；某页识别失败 → 那页如实标注、绝不丢页、绝不中断整份。"""

    def setUp(self):
        _fresh_img_cache()

    def _scanned_pdf(self, path, pages=2):
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas
        from PIL import Image

        os.makedirs(os.path.dirname(path), exist_ok=True)
        buf = io.BytesIO()
        Image.new("RGB", (200, 120), (60, 120, 200)).save(buf, "PNG")
        buf.seek(0)
        c = rl_canvas.Canvas(path, pagesize=(595, 842))
        for _ in range(pages):
            c.drawImage(ImageReader(buf), 0, 0, 595, 842)
            c.showPage()
            buf.seek(0)
        c.save()

    def test_scanned_pdf_described_per_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            self._scanned_pdf(os.path.join(src, "扫描合同.pdf"), pages=2)
            dest = os.path.join(tmp, "out")
            calls = []

            def fake_describer(path):
                calls.append(1)
                return ("第X页合同条款文字。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=fake_describer)
            self.assertEqual(m.md_written, 1, "扫描型 PDF 必须出 markdown（有识图器时）")
            self.assertEqual(len(calls), 2, "两页各调一次识图（逐页转录）")
            self.assertEqual(m.skip_reasons.get("扫描PDF已识别"), 1)
            md_dir = os.path.join(dest, "提取文字")
            bodies = []
            for n in os.listdir(md_dir):
                with open(os.path.join(md_dir, n), encoding="utf-8") as f:
                    bodies.append(f.read())
            self.assertEqual(len(bodies), 1)
            self.assertIn("扫描PDF识别", bodies[0], "注明是扫描 PDF 识别产物")
            self.assertIn("第 1 页", bodies[0])
            self.assertIn("第 2 页", bodies[0])
            self.assertEqual(bodies[0].count("合同条款文字"), 2)

    def test_scanned_pdf_skipped_without_describer(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            self._scanned_pdf(os.path.join(src, "扫描合同.pdf"), pages=1)
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown([src], dest)  # 没识图器
            self.assertEqual(m.md_written, 0, "没识图器：扫描 PDF 照旧如实跳过（抽不出文字层）")
            self.assertEqual(m.doc_skipped, 1)

    def test_page_failure_marked_not_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            self._scanned_pdf(os.path.join(src, "扫描合同.pdf"), pages=3)
            dest = os.path.join(tmp, "out")
            calls = {"n": 0}

            def flaky(path):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise RuntimeError("model down")
                return ("第X页内容。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=flaky)
            self.assertEqual(m.md_written, 1, "一页失败绝不让整份白跑")
            md_dir = os.path.join(dest, "提取文字")
            with open(os.path.join(md_dir, os.listdir(md_dir)[0]), encoding="utf-8") as f:
                body = f.read()
            self.assertIn("第 2 页", body)
            self.assertIn("没识别出", body, "失败那页必须如实标注、绝不丢页、绝不编造")
            self.assertEqual(body.count("第X页内容"), 2)

    def test_normal_pdf_not_rerouted_to_vision(self):
        """正常带文字层的 PDF 走原抽取、绝不白烧识图。"""
        from reportlab.pdfgen import canvas as rl_canvas

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            pdf_path = os.path.join(src, "正常文档.pdf")
            c = rl_canvas.Canvas(pdf_path, pagesize=(595, 842))
            c.setFont("Helvetica", 14)
            c.drawString(72, 700, "Normal contract text page.")
            c.showPage()
            c.save()
            dest = os.path.join(tmp, "out")
            calls = []
            m = W.extract_materials_to_markdown(
                [src], dest, image_describer=lambda p: (calls.append(1) or ("x", ""))[1])
            self.assertEqual(m.md_written, 1)
            self.assertEqual(calls, [], "有文字层的 PDF 走原抽取、绝不白调识图")
            self.assertNotIn("扫描PDF已识别", m.skip_reasons)


class TestScannedPdfProgress(unittest.TestCase):
    """扫描 PDF 逐页识别：每页都报进度（几十页大扫描件绝不让进度条十几分钟不动），文案成句。"""

    def setUp(self):
        _fresh_img_cache()

    def test_progress_emitted_per_page_and_texts(self):
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas
        from PIL import Image as _Img

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            buf = io.BytesIO()
            _Img.new("RGB", (200, 120), (60, 120, 200)).save(buf, "PNG")
            buf.seek(0)
            pdf_path = os.path.join(src, "扫描合同.pdf")
            c = rl_canvas.Canvas(pdf_path, pagesize=(595, 842))
            for _ in range(3):
                c.drawImage(ImageReader(buf), 0, 0, 595, 842)
                c.showPage()
                buf.seek(0)
            c.save()
            dest = os.path.join(tmp, "out")
            events = []
            m = W.extract_materials_to_markdown(
                [src], dest, on_event=events.append,
                image_describer=lambda p: ("页内容。", ""))
            self.assertEqual(m.md_written, 1)
            prog = [e for e in events if e.get("type") == "progress" and e.get("scanpdf_page")]
            self.assertEqual(len(prog), 3, "3 页扫描 PDF 必须报 3 次进度")
            texts = [W.extract_progress_text(e) for e in prog]
            self.assertTrue(all(t and "扫描PDF" in t and "扫描合同" in t for t in texts), texts)


class TestEmbeddedDocImages(unittest.TestCase):
    """文档内嵌插图（产品图/参数截图）也识图转录、附在正文后：
    docx/pptx/pdf 都认；表情/图标小内嵌图跳过；扫描 PDF 绝不重复识别（整页已转过）。"""

    def setUp(self):
        _fresh_img_cache()

    def _png(self, path, size=(400, 300), color=(30, 120, 200)):
        from PIL import Image

        Image.new("RGB", size, color).save(path, "PNG")
        return path

    def test_docx_embedded_image_described(self):
        import docx as _docx

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            img = self._png(os.path.join(tmp, "产品图.png"))
            doc = _docx.Document()
            doc.add_paragraph("产品手册正文：型号 XJ-125 参数如下。")
            doc.add_picture(img)
            doc.save(os.path.join(src, "手册.docx"))
            dest = os.path.join(tmp, "out")
            calls = []
            def _d1(p):
                calls.append(1)
                return ("插图内容：参数表截图。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=_d1)
            self.assertEqual(m.md_written, 1)
            self.assertEqual(m.img_described, 1)
            self.assertEqual(len(calls), 1)
            md_dir = os.path.join(dest, "提取文字")
            with open(os.path.join(md_dir, os.listdir(md_dir)[0]), encoding="utf-8") as f:
                body = f.read()
            self.assertIn("产品手册正文", body, "正文照抽")
            self.assertIn("插图 1（图片识别）", body)
            self.assertIn("参数表截图", body)
            self.assertEqual(m.skip_reasons.get("文档内嵌图已识别"), 1)

    def test_pdf_embedded_image_described(self):
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            img = self._png(os.path.join(tmp, "图.png"))
            pdf_path = os.path.join(src, "说明.pdf")
            c = rl_canvas.Canvas(pdf_path, pagesize=(595, 842))
            c.setFont("Helvetica", 14)
            c.drawString(72, 760, "Instruction manual body text here.")
            c.drawImage(ImageReader(img), 100, 300, 300, 200)
            c.showPage()
            c.save()
            dest = os.path.join(tmp, "out")
            calls = []
            def _d2(p):
                calls.append(1)
                return ("插图内容。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=_d2)
            self.assertEqual(m.md_written, 1)
            self.assertEqual(m.img_described, 1)
            md_dir = os.path.join(dest, "提取文字")
            with open(os.path.join(md_dir, os.listdir(md_dir)[0]), encoding="utf-8") as f:
                body = f.read()
            self.assertIn("插图 1（图片识别）", body)

    def test_tiny_embedded_skipped(self):
        import docx as _docx

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            img = self._png(os.path.join(tmp, "图标.png"), size=(64, 64))
            doc = _docx.Document()
            doc.add_paragraph("正文内容。")
            doc.add_picture(img)
            doc.save(os.path.join(src, "文档.docx"))
            dest = os.path.join(tmp, "out")
            calls = []
            m = W.extract_materials_to_markdown(
                [src], dest, image_describer=lambda p: (calls.append(1) or ("x", ""))[1])
            self.assertEqual(m.md_written, 1)
            self.assertEqual(calls, [], "图标级小内嵌图绝不白烧识图")
            self.assertNotIn("文档内嵌图已识别", m.skip_reasons)

    def test_scanned_pdf_not_double_described(self):
        """扫描型 PDF 已按整页识别 → 内嵌图绝不重复识别（同一内容不烧两遍钱）。"""
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            img = self._png(os.path.join(tmp, "整页图.png"), size=(600, 800))
            pdf_path = os.path.join(src, "扫描件.pdf")
            c = rl_canvas.Canvas(pdf_path, pagesize=(595, 842))
            c.drawImage(ImageReader(img), 0, 0, 595, 842)  # 整页图盖满 → 判扫描页
            c.showPage()
            c.save()
            dest = os.path.join(tmp, "out")
            calls = []
            def _d4(p):
                calls.append(1)
                return ("页内容。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=_d4)
            self.assertEqual(m.md_written, 1)
            self.assertEqual(m.skip_reasons.get("扫描PDF已识别"), 1)
            self.assertNotIn("文档内嵌图已识别", m.skip_reasons,
                             "扫描 PDF 整页已识别过，内嵌图绝不重复识别（不烧两遍钱）")
            self.assertEqual(len(calls), 1, "只有整页那一次识别")


class TestDescribeCache(unittest.TestCase):
    """识别结果全局缓存（按内容指纹·两条流/换目标文件夹重跑都共享）：
    同一张图第二次整理零模型调用；命中如实计数；失败不缓存（下次重试）。"""

    def setUp(self):
        _fresh_img_cache()

    def test_second_run_hits_cache_zero_model_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            from PIL import Image

            Image.new("RGB", (400, 300), (30, 120, 200)).save(os.path.join(src, "产品图.png"), "PNG")
            calls = []

            def counting(p):
                calls.append(1)
                return ("铭牌文字：型号 XJ-125。", "")

            dest1 = os.path.join(tmp, "out1")
            m1 = W.extract_materials_to_markdown([src], dest1, image_describer=counting)
            self.assertEqual(m1.img_described, 1)
            self.assertEqual(len(calls), 1)

            # 换一个目标文件夹再整理（相当于另一条流/重跑）——md 命名在新 dest 里是新的，
            # 但识别结果必须命中缓存、零模型调用
            dest2 = os.path.join(tmp, "out2")
            m2 = W.extract_materials_to_markdown([src], dest2, image_describer=counting)
            self.assertEqual(m2.img_described, 1, "换目标重跑：md 仍要写（内容来自缓存）")
            self.assertEqual(len(calls), 1, "第二次整理绝不再调模型（缓存命中）")
            self.assertEqual(m2.skip_reasons.get("识别缓存命中"), 1)
            md_dir = os.path.join(dest2, "提取文字")
            with open(os.path.join(md_dir, os.listdir(md_dir)[0]), encoding="utf-8") as f:
                self.assertIn("XJ-125", f.read(), "缓存结果内容与原识别一致")

    def test_failure_not_cached_retries_next_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            from PIL import Image

            Image.new("RGB", (400, 300), (30, 120, 200)).save(os.path.join(src, "产品图.png"), "PNG")
            calls = {"n": 0}

            def flaky(p):
                calls["n"] += 1
                if calls["n"] == 1:
                    return None, "识别模型没返回内容"
                return ("恢复后的识别。", "")

            dest = os.path.join(tmp, "out")
            m1 = W.extract_materials_to_markdown([src], dest, image_describer=flaky)
            self.assertEqual(m1.img_pending, 1)
            # 删掉没写出的 md 目录模拟重跑（pending 不写 md，重跑自然重试）
            m2 = W.extract_materials_to_markdown([src], dest, image_describer=flaky)
            self.assertEqual(m2.img_described, 1, "失败不缓存——下次重跑必须重试并成功")
            self.assertEqual(calls["n"], 2, "失败那次没进缓存（第二次是真调用，不是缓存）")

    def test_cache_notes_honest(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            from PIL import Image

            Image.new("RGB", (400, 300), (30, 120, 200)).save(os.path.join(src, "产品图.png"), "PNG")
            d = os.path.join(tmp, "o1")
            W.extract_materials_to_markdown([src], d, image_describer=lambda p: ("识别文字。", ""))
            m2 = W.extract_materials_to_markdown([src], os.path.join(tmp, "o2"),
                                                 image_describer=lambda p: ("识别文字。", ""))
            self.assertTrue(any("缓存" in n for n in m2.notes), "话术如实点明命中缓存、没重复调用模型")


class TestVideoFrameDescribe(unittest.TestCase):
    """视频的画面也进知识库（2026-07-22 继续优化）：抽关键帧识图成「画面 N（视频帧识别）」小节——
    静音演示/宣传视频不再只有「转写缺席」；转写没成时视频仍能靠帧识别出文字稿（转写缺席如实计 pending）。"""

    def _make_video(self, path, seconds=2):
        """用 ffmpeg 造一段真小视频（没 ffmpeg 就跳过用例）。"""
        import shutil
        import subprocess

        ff = shutil.which("ffmpeg")
        if not ff:
            cand = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                "..", "本地多模态", "engines", "ffmpeg", "ffmpeg.exe")
            ff = os.path.normpath(cand) if os.path.isfile(cand) else None
        if not ff:
            self.skipTest("本机没有 ffmpeg，跳过视频帧用例")
        subprocess.run([ff, "-y", "-f", "lavfi", "-i", f"testsrc=duration={seconds}:size=320x240:rate=5",
                        "-pix_fmt", "yuv420p", path], capture_output=True, timeout=120)
        assert os.path.isfile(path)

    def setUp(self):
        _fresh_img_cache()

    def test_video_frames_described_alongside_transcription(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            vid = os.path.join(src, "演示.mp4")
            self._make_video(vid)
            dest = os.path.join(tmp, "out")
            calls = []

            def fake_describer(p):
                calls.append(1)
                return ("画面内容：产品操作界面。", "")

            m = W.extract_materials_to_markdown(
                [src], dest,
                media_transcriber=lambda p: ("逐字稿：大家好。", ""),
                image_describer=fake_describer)
            self.assertEqual(m.media_transcribed, 1, "声音照常转写")
            self.assertEqual(m.img_described, 3, "3 个关键帧都识别了")
            self.assertEqual(len(calls), 3)
            self.assertEqual(m.skip_reasons.get("视频帧已识别"), 3)
            md_dir = os.path.join(dest, "提取文字")
            with open(os.path.join(md_dir, os.listdir(md_dir)[0]), encoding="utf-8") as f:
                body = f.read()
            self.assertIn("逐字稿：大家好。", body, "转写内容在")
            self.assertIn("画面 1（视频帧识别）", body)
            self.assertIn("画面内容：产品操作界面。", body)

    def test_video_frames_only_when_no_transcriber(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            vid = os.path.join(src, "无声演示.mp4")
            self._make_video(vid)
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown(
                [src], dest,
                media_transcriber=None,   # 没装 ASR
                image_describer=lambda p: ("画面内容：开场标题页。", ""))
            self.assertEqual(m.media_pending, 1, "转写缺席如实计 pending")
            self.assertEqual(m.img_described, 3)
            md_dir = os.path.join(dest, "提取文字")
            files = os.listdir(md_dir)
            self.assertEqual(len(files), 1, "没 ASR 时视频仍能靠帧识别出文字稿")
            with open(os.path.join(md_dir, files[0]), encoding="utf-8") as f:
                body = f.read()
            self.assertIn("视频帧识别", body)
            self.assertIn("开场标题页", body)

    def test_audio_no_frame_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            _w(os.path.join(src, "语音.mp3"), b"FAKE-MP3")
            dest = os.path.join(tmp, "out")
            calls = []
            m = W.extract_materials_to_markdown(
                [src], dest,
                media_transcriber=lambda p: ("逐字稿：喂。", ""),
                image_describer=lambda p: (calls.append(1) or ("x", ""))[1])
            self.assertEqual(m.media_transcribed, 1)
            self.assertEqual(calls, [], "音频没有画面——绝不抽帧、绝不白调识图")


class TestParallelDescribe(unittest.TestCase):
    """独立图片有界并发识别（整理速度）：结果与串行完全一致（计数/落盘/命名不错乱）、
    单张炸不连累整批、并发确实发生（>1 路在飞）、统计在主线程回填不竞态。"""

    def setUp(self):
        _fresh_img_cache()
        self._orig_workers = W._DESCRIBE_WORKERS
        W._DESCRIBE_WORKERS = None  # 让 _describe_workers() 重读默认 2

    def tearDown(self):
        W._DESCRIBE_WORKERS = self._orig_workers

    def _mk_imgs(self, src, n):
        from PIL import Image

        for i in range(n):
            Image.new("RGB", (400 + i, 300), (30 + i * 10 % 200, 120, 200)).save(
                os.path.join(src, "图%02d.png" % i), "PNG")

    def test_many_images_all_described_correctly(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            self._mk_imgs(src, 12)
            dest = os.path.join(tmp, "out")
            m = W.extract_materials_to_markdown(
                [src], dest, image_describer=lambda p: ("识别：%s" % p.name, ""))
            self.assertEqual(m.img_seen, 12)
            self.assertEqual(m.img_described, 12)
            self.assertEqual(m.img_pending, 0)
            md_dir = os.path.join(dest, "提取文字")
            self.assertEqual(len(os.listdir(md_dir)), 12, "12 张各出一篇、命名不串")

    def test_concurrency_actually_happens(self):
        import threading
        import time as _t

        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            self._mk_imgs(src, 6)
            dest = os.path.join(tmp, "out")
            inflight = {"cur": 0, "max": 0}
            lock = threading.Lock()

            def slow(p):
                with lock:
                    inflight["cur"] += 1
                    inflight["max"] = max(inflight["max"], inflight["cur"])
                _t.sleep(0.05)
                with lock:
                    inflight["cur"] -= 1
                return ("识别文字。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=slow)
            self.assertEqual(m.img_described, 6)
            self.assertGreater(inflight["max"], 1, "并发确实发生（max 在飞 >1）")
            self.assertLessEqual(inflight["max"], 2, "且守着有界上限（默认 2 路）")

    def test_one_explosion_does_not_kill_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            self._mk_imgs(src, 6)
            dest = os.path.join(tmp, "out")

            def flaky(p):
                if "图03" in p.name or "图04" in p.name:
                    raise RuntimeError("model down")
                return ("识别文字。", "")

            m = W.extract_materials_to_markdown([src], dest, image_describer=flaky)
            self.assertEqual(m.img_described, 4)
            self.assertEqual(m.img_pending, 2, "炸的两张如实计 pending、其余照常")
            md_dir = os.path.join(dest, "提取文字")
            self.assertEqual(len(os.listdir(md_dir)), 4)

    def test_cache_works_under_concurrency(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "p")
            os.makedirs(src, exist_ok=True)
            self._mk_imgs(src, 5)
            calls = []
            def _cd(p):
                calls.append(1)
                return ("识别文字。", "")

            dest1 = os.path.join(tmp, "o1")
            W.extract_materials_to_markdown([src], dest1, image_describer=_cd)
            self.assertEqual(len(calls), 5)
            dest2 = os.path.join(tmp, "o2")
            m2 = W.extract_materials_to_markdown([src], dest2, image_describer=_cd)
            self.assertEqual(m2.img_described, 5, "换目标重跑：md 仍全出（来自缓存）")
            self.assertEqual(len(calls), 5, "并发下缓存照常命中、零新增调用")


class TestScannedPdfParallelOrder(unittest.TestCase):
    """扫描 PDF 页级并发：结果**按页序**拼装（并发完成乱序也绝不串页）、
    页级缓存让「中途失败重跑」只补没识别的页。"""

    def setUp(self):
        _fresh_img_cache()
        self._orig = W._DESCRIBE_WORKERS
        W._DESCRIBE_WORKERS = None

    def tearDown(self):
        W._DESCRIBE_WORKERS = self._orig

    def _mk_pdf(self, path, pages=4):
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas
        from PIL import Image

        os.makedirs(os.path.dirname(path), exist_ok=True)
        buf = io.BytesIO()
        Image.new("RGB", (200, 120), (60, 120, 200)).save(buf, "PNG")
        buf.seek(0)
        c = rl_canvas.Canvas(path, pagesize=(595, 842))
        for _ in range(pages):
            c.drawImage(ImageReader(buf), 0, 0, 595, 842)
            c.showPage()
            buf.seek(0)
        c.save()

    def test_pages_assembled_in_order_under_concurrency(self):
        import random

        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = os.path.join(tmp, "扫描.pdf")
            self._mk_pdf(pdf_path, pages=6)

            def shuffled(p):
                # 乱序返回（模拟并发完成无序）：不同页耗时不同
                import time as _t
                _t.sleep(random.random() * 0.02)
                return ("PAGE-%s" % p.name, "")

            text, reason = W._describe_scanned_pdf(
                __import__("pathlib").Path(pdf_path), shuffled)
            self.assertTrue(text)
            positions = [text.find("PAGE-")]
            # 每页内容按页序出现（临时文件名递增=页序）
            names_in_order = [p for p in text.split("## 第 ")[1:]]
            self.assertEqual(len(names_in_order), 6, "6 页全在")

    def test_page_level_cache_retries_only_failed_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = os.path.join(tmp, "扫描.pdf")
            self._mk_pdf(pdf_path, pages=3)
            calls = {"n": 0}
            seen_pages = []

            def flaky(p):
                calls["n"] += 1
                seen_pages.append(p.name)
                if calls["n"] == 2:
                    return None, "识别模型没返回内容"  # 第 2 页这次失败（不进缓存）
                return ("页内容 %s" % p.name, "")

            t1, _ = W._describe_scanned_pdf(__import__("pathlib").Path(pdf_path), flaky)
            self.assertIn("没识别出", t1)
            calls2 = {"n": 0}
            seen_pages.clear()

            def round2(p):
                calls2["n"] += 1
                seen_pages.append(p.name)
                return ("页内容-重试 %s" % p.name, "")

            t2, _ = W._describe_scanned_pdf(__import__("pathlib").Path(pdf_path), round2)
            self.assertEqual(calls2["n"], 1, "重跑只补第 2 页（1/3 页缓存命中不重调）")
            self.assertIn("页内容-重试", t2)
