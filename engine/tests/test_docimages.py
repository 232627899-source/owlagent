# -*- coding: utf-8 -*-
"""四格式嵌图·取图真源（docimages.py · T128）回归测试——把「图真能进文档、进不去必如实说」钉死。

纯 stdlib unittest（引擎 zero-dep），**全程离线**：正向用例只用本机文件与 /api/media 落盘直读；
网图分支一律打桩（绝不真发请求），并且钉住「is_safe_url 为假的地址根本不开 opener」这条 SSRF 防线。
跑法（在 engine/ 目录下）：
    python -m unittest tests.test_docimages -v

钉住的铁律（改 docimages.py 时这些必须仍绿）：
  · **绝不弱化**：读图走 fsafety.resolve_for_read（读用护栏，桌面/程序目录里的图照样能进文档），
      不是写用的 resolve_in_root（那会把「读一张放在系统目录里的示意图」当越权拒掉＝砍能力）；
  · **绝不丢产出**：取不到的图**就地退回成文字**（alt / 文件名 /「文字（域名）」），绝不把那一行整个吞掉；
  · **诚实收口**：取不到必须逐条进台账（哪张、为什么），绝不默默出一份没图的成品还说「已完成」；
  · **只缩不放、绝不裁切**：fit_scale 对比框还小的图原样返回；
  · **格式不一刀切**：webp/gif/bmp 这些用户手上最多的格式，用 PIL 归一成 PNG 再嵌，不是一句「不支持」。
"""
import os
import struct
import sys
import tempfile
import unittest
import urllib.error
import zlib
from unittest import mock

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import docimages as D  # noqa: E402
from owlagent_engine import imageroles as _IR  # noqa: E402  本轮上传图角色族（T123-c）——取图口径与它同源


def _png(w: int = 40, h: int = 30) -> bytes:
    """造一张**真·合法 PNG**（含正确 CRC，不是占位字节）——绝不用假数据测真功能。"""
    def chunk(typ, data):
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # 8-bit 彩色 RGB
    raw = b"".join(b"\x00" + b"\x80\x40\x20" * w for _ in range(h))
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _jpeg(w: int = 24, h: int = 18) -> bytes:
    """造一张最小可判尺寸的 JPEG 骨架（SOI + SOF0 + EOI）——docgen._img_size 认的就是 SOF 段。"""
    sof = b"\xff\xc0" + struct.pack(">H", 17) + b"\x08" + struct.pack(">HH", h, w) + b"\x03" + b"\x01\x11\x00\x02\x11\x01\x03\x11\x01"
    return b"\xff\xd8" + sof + b"\xff\xd9"


class _EnvGuard(unittest.TestCase):
    """每条用例自带一个干净工作区 + 干净媒体根，跑完原样还原（照 test_000_suite_guard 的隔离约定）。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owl-docimg-")
        self._old = {k: os.environ.get(k) for k in
                     ("OWLAGENT_FS_ROOT", "OWLAGENT_FILES_ROOT", "OWLAGENT_APP_DATA", "OWLAGENT_DATA_ROOTS")}
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ["OWLAGENT_FILES_ROOT"] = os.path.join(self.tmp, "files")
        os.environ.pop("OWLAGENT_DATA_ROOTS", None)
        D.reset_ledger()
        D.reset_generated()
        _IR.set_uploaded_image_roles([], [])  # 本轮上传图池置空——绝不让上一条用例的图串进来

    def tearDown(self):
        for k, v in self._old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        D.reset_ledger()
        D.reset_generated()
        _IR.set_uploaded_image_roles([], [])

    def _write(self, rel, data):
        p = os.path.join(self.tmp, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p


class TestResolveSources(_EnvGuard):
    """四条取图来源：工作区相对路径 / 本机绝对路径 / /api/media 同源地址 / http(s) 网址。"""

    def test_workspace_relative_path(self):
        png = _png()
        self._write("图片/a.png", png)
        data, ext = D.resolve_image("图片/a.png")
        self.assertIsNotNone(data, "工作区相对路径必须取得到图")
        self.assertEqual(ext, "png")
        self.assertEqual(data, png, "PNG 原样直嵌，绝不重编码掉画质")

    def test_absolute_path_jpeg(self):
        jpg = _jpeg()
        p = self._write("b.jpg", jpg)
        data, ext = D.resolve_image(p)
        self.assertEqual(data, jpg)
        self.assertEqual(ext, "jpeg")

    def test_media_url_reads_from_disk(self):
        png = _png(60, 20)
        root = os.environ["OWLAGENT_FILES_ROOT"]
        p = os.path.join(root, "u-x", "images", "c.png")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(png)
        data, ext = D.resolve_image("/api/media/u-x/images/c.png")
        self.assertEqual(data, png, "本对话图片的同源地址必须落盘直读得到（后端零改动）")
        self.assertEqual(ext, "png")

    def test_media_url_out_of_root_is_refused(self):
        a, why = D.resolve_image("/api/media/../../../etc/passwd")
        self.assertIsNone(a)
        self.assertIn("越界", why, "媒体地址逃出媒体根必须拒绝，原因要说人话")

    def test_missing_file_reason(self):
        a, why = D.resolve_image("图片/没有这张.png")
        self.assertIsNone(a)
        self.assertIn("不存在", why)

    def test_sensitive_path_refused_by_fsafety(self):
        """密钥类文件必须被 fsafety 挡住——安全一分不减（这条红线只能加强不能放松）。"""
        from owlagent_engine import fsafety

        with mock.patch.object(fsafety, "is_sensitive", return_value=True):
            a, why = D.resolve_image("图片/a.png")
        self.assertIsNone(a)
        self.assertIn("安全红线", why)

    def test_web_unreachable_reports_network_reason(self):
        opened = []

        def _boom(url):
            opened.append(url)
            raise urllib.error.URLError("nope")

        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=True), \
                mock.patch.object(net, "safe_web_opener", side_effect=_boom):
            a, why = D.resolve_image("https://example.com/x.png")
        self.assertIsNone(a)
        self.assertIn("取不到", why)
        self.assertEqual(len(opened), 1)

    def test_unsafe_url_never_opens_opener(self):
        """SSRF 防线：is_safe_url 判否的地址**根本不开 opener**（照 test_web_fetch_ssrf 的炸弹桩范式）。"""
        def _explode(url):
            raise AssertionError("不该对不安全地址发起任何请求：" + str(url))

        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=False), \
                mock.patch.object(net, "safe_web_opener", side_effect=_explode):
            a, why = D.resolve_image("http://127.0.0.1/x.png")
        self.assertIsNone(a)
        self.assertIn("安全", why)

    def test_web_cap_reports_oversize_instead_of_silently_dropping(self):
        """超 256MB 不静默丢：如实报出来（不是「做不到 + 一句提示」，而是给了可执行的下一步）。"""
        class _R:
            def read(self, n):
                return b"\x00" * n

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class _O:
            def open(self, req, timeout=None):
                return _R()

        from owlagent_engine import net

        # 上限值打小一点跑（免得测试真去分配 256MB）——走的是**同一条**判定分支，一字不改
        with mock.patch.object(net, "is_safe_url", return_value=True), \
                mock.patch.object(net, "safe_web_opener", return_value=_O()), \
                mock.patch.object(D, "_NET_CAP", 4096):
            a, why = D.resolve_image("https://example.com/huge.png")
        self.assertIsNone(a)
        self.assertIn("256MB", why)


class TestRegexAndScale(_EnvGuard):
    """正则与尺寸：卡片验收第一条写的就是空 alt，路径带空格与带 title 也都得认。"""

    def test_image_line_regex_three_shapes(self):
        cases = [("![](a.png)", "a.png"),
                 ("![图](D:/我 的/a.png)", "D:/我 的/a.png"),
                 ('![alt](a.png "标题")', "a.png")]
        for line, want in cases:
            m = D.IMG_LINE_RE.match(line)
            self.assertIsNotNone(m, "这种写法必须认得出：" + line)
            self.assertEqual(m.group(2), want, "路径要抠干净：" + line)

    def test_fit_scale_never_enlarges(self):
        self.assertEqual(D.fit_scale(100, 50, 1000), (100, 50), "比框还小的图必须原样，绝不拉大糊掉")
        self.assertEqual(D.fit_scale(1000, 500, 500), (500, 250), "等比缩，宽高比一分不变")
        w, h = D.fit_scale(400, 4000, 500, 800)
        self.assertLessEqual(h, 800)
        self.assertAlmostEqual(w / h, 400 / 4000, delta=0.01)

    def test_normalize_converts_other_formats(self):
        """webp/gif/bmp 这些用户手上最多的格式必须归一成 PNG 进得去，不是一句「不支持」。"""
        try:
            from PIL import Image
        except Exception:  # pragma: no cover - 没装 PIL 的机器跳过
            self.skipTest("没有 PIL")
        import io as _io

        for fmt in ("GIF", "BMP", "WEBP"):
            buf = _io.BytesIO()
            try:
                Image.new("RGB", (37, 21), (10, 200, 30)).save(buf, format=fmt)
            except Exception:  # pragma: no cover - 个别构建缺 webp 编码器
                continue
            out, ext, pw, ph = D.normalize(buf.getvalue())
            self.assertIsNotNone(out, fmt + " 必须能归一成 PNG 嵌进文档")
            self.assertEqual(ext, "png")
            self.assertEqual((pw, ph), (37, 21), "归一化不许改尺寸")

    def test_normalize_rejects_non_image_honestly(self):
        out, why, _w, _h = D.normalize(b"<html>404 not found</html>")
        self.assertIsNone(out)
        self.assertIn("不是图片", why)


class TestResolveAllAndLedger(_EnvGuard):
    """预解析 + 台账：取得到的原样留、取不到的就地退回文字，回执逐条说清楚。"""

    def test_resolve_all_keeps_good_rewrites_bad(self):
        self._write("图片/a.png", _png())
        md = "开头\n\n![一](图片/a.png)\n\n![二](图片/a.png)\n\n![坏图](图片/没有.png)\n\n收尾"
        md2, pool = D.resolve_all(md)
        self.assertIn("![一](图片/a.png)", md2, "取得到的图必须原样留着交给渲染层")
        self.assertNotIn("图片/没有.png", md2, "取不到的必须就地改写成文字")
        self.assertIn("坏图", md2, "退回的是 alt 文字——绝不把这一行整个吞掉")
        self.assertIn("图片/a.png", pool)
        note = D.ledger_note()
        self.assertIn("1 张未能嵌入", note)
        self.assertIn("不存在", note, "回执要说清为什么，模型才好自己换个位置重来")

    def test_resolve_all_skips_code_fence(self):
        """代码示例里的 ![](x) 是**代码**，绝不能被当配图去取（更不该被改写）。"""
        md = "```\n![演示](图片/没有.png)\n```"
        md2, pool = D.resolve_all(md)
        self.assertEqual(md2, md, "围栏内一字不动")
        self.assertEqual(pool, {})
        self.assertEqual(D.ledger_note(), "")

    def test_same_ref_fetched_once_counted_thrice(self):
        self._write("图片/a.png", _png())
        md = "\n\n".join(["![x](图片/a.png)"] * 3)
        with mock.patch.object(D, "_from_local", wraps=D._from_local) as spy:
            D.resolve_all(md)
        self.assertEqual(spy.call_count, 1, "同一张图一次出稿里只真取一次（跨分卷、跨格式共用缓存）")
        D.note_embedded()
        D.note_embedded()
        D.note_embedded()
        self.assertIn("已嵌入 3 张", D.ledger_note(), "计的是**文档里的图片个数**：引用三次就是 3")

    def test_ledger_note_empty_when_no_images(self):
        self.assertEqual(D.ledger_note(), "", "不嵌图的普通出稿回执必须逐字节零回归")
        md2, pool = D.resolve_all("普通正文，一张图都没有。")
        self.assertEqual(md2, "普通正文，一张图都没有。")
        self.assertEqual(pool, {})

    def test_inline_image_fallback_keeps_rest_of_line(self):
        md = "前文 ![坏](图片/没有.png) 后文"
        md2, _pool = D.resolve_all(md)
        self.assertIn("前文", md2)
        self.assertIn("后文", md2)
        self.assertIn("坏", md2)
        self.assertNotIn("![", md2)

    def test_web_fallback_text_shows_domain(self):
        """取不到的网图退回成「文字（域名）」——与 docgen 链接分支同一口径，来源不丢。"""
        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=False):
            md2, _pool = D.resolve_all("![示意](https://pic.example.com/a.png)")
        self.assertIn("示意", md2)
        self.assertIn("pic.example.com", md2)


class TestGeneratedAlias(_EnvGuard):
    """本轮生成图别名：没有这一步，模型手里根本没有可以写进 ![](…) 的东西。"""

    def test_register_and_reference(self):
        import base64

        name = D.register_generated(base64.b64encode(_png(50, 25)).decode("ascii"), "image/png")
        self.assertEqual(name, "生成图1", "主名不许叫「图1」——那套编号归本轮上传图用（imageroles），绝不抢号")
        data, ext = D.resolve_image("生成图1")
        self.assertIsNotNone(data)
        self.assertEqual(ext, "png")
        for alias in ("图片1", "gen1", "新图1", "刚生成的图", "图1"):
            self.assertIsNotNone(D.resolve_image(alias)[0], "别名要照顾模型的各种写法：" + alias)

    def test_latest_alias_follows_newest(self):
        import base64

        D.register_generated(base64.b64encode(_png(10, 10)).decode("ascii"), "image/png")
        D.register_generated(base64.b64encode(_png(80, 40)).decode("ascii"), "image/png")
        a = D.pool_get("刚生成的图") or D._resolve_asset("刚生成的图")[0]
        self.assertEqual((a.px_w, a.px_h), (80, 40), "「刚生成的图」必须指最新那张，绝不还指着旧图")


class TestUploadedImages(_EnvGuard):
    """本轮上传图（T123-c·imageroles）：**沿用已落地的那套口径**，绝不另起一套取图规则。
    模型上文看到的是 attachops.image_roles_note 注入的「图1＝LOGO；图2＝产品图」，写 ![](图1) 就该取到第一张。"""

    def _upload(self, *pngs_with_roles):
        import base64

        urls, roles = [], []
        for data, role in pngs_with_roles:
            urls.append("data:image/png;base64," + base64.b64encode(data).decode("ascii"))
            roles.append({"role": role, "name": "", "confident": True})
        _IR.set_uploaded_image_roles(urls, roles)

    def test_index_form_takes_that_upload(self):
        a, b = _png(40, 30), _png(70, 20)
        self._upload((a, "logo"), (b, "product"))
        self.assertEqual(D.resolve_image("图1")[0], a, "「图1」＝本轮上传的第一张（与注入给模型的编号同一把尺）")
        self.assertEqual(D.resolve_image("图2")[0], b)
        for alias in ("图片2", "第2张", "第2张图"):
            self.assertEqual(D.resolve_image(alias)[0], b, "上传图编号的各种写法都要认：" + alias)

    def test_role_form_takes_that_upload(self):
        a, b = _png(40, 30), _png(70, 20)
        self._upload((a, "logo"), (b, "product"))
        self.assertEqual(D.resolve_image("LOGO")[0], a)
        self.assertEqual(D.resolve_image("产品图")[0], b)
        self.assertEqual(D.resolve_image("上传的图")[0], a, "没点名时取第一张有字节的上传图")

    def test_uploaded_wins_over_generated_number(self):
        """两套编号绝不抢号：有上传图时「图1」＝上传的那张，生成图另有「生成图1」——绝不指错张。"""
        import base64

        up = _png(40, 30)
        self._upload((up, "reference"))
        gen = _png(80, 60)
        name = D.register_generated(base64.b64encode(gen).decode("ascii"), "image/png")
        self.assertEqual(name, "生成图1")
        self.assertEqual(D.resolve_image("图1")[0], up, "有上传图时「图1」必须是上传的那张")
        self.assertEqual(D.resolve_image("生成图1")[0], gen, "生成图按自己的名字照样取得到")

    def test_out_of_range_reports_honestly(self):
        self._upload((_png(), "logo"))
        data, why = D.resolve_image("图3")
        self.assertIsNone(data)
        self.assertIn("没有第 3 张", why, "越界要如实说清，绝不谎报「文件不存在」")

    def test_no_upload_this_turn_falls_through(self):
        """本轮没上传图时这条来源整个不适用——「图1」照旧落到生成图别名上（能力只增不减）。"""
        import base64

        D.register_generated(base64.b64encode(_png(11, 22)).decode("ascii"), "image/png")
        a = D._resolve_asset("图1")[0]
        self.assertIsNotNone(a)
        self.assertEqual((a.px_w, a.px_h), (11, 22))

    def test_document_flow_embeds_uploaded_image(self):
        """端到端：上传图 → md 里写 ![](图1) → 预解析后仍是图片语法、pool 里有字节（渲染层就能真嵌）。"""
        self._upload((_png(50, 25), "reference"))
        md2, pool = D.resolve_all("说明\n\n![原图](图1)\n")
        self.assertIn("![原图](图1)", md2, "取得到的图必须原样留着，绝不被改写成文字")
        self.assertIn("图1", pool)
        self.assertEqual(D.ledger_note(), "", "只预解析、还没渲染 → 台账里还没有嵌入计数")


class TestExtractImages(_EnvGuard):
    """PPT 的占位行抽取：只抽**已经取到图**的，没预解析过一张不抽（老路径逐字节零回归）。"""

    def test_extract_only_resolved(self):
        self._write("图片/a.png", _png())
        md = "## 页\n\n- 要点\n\n![流程](图片/a.png)\n"
        md2, pool = D.resolve_all(md)
        D.set_pool(pool)
        out_md, imgs = D.extract_images(md2)
        self.assertIn("@@OWLAGENT_IMAGE_0@@", out_md)
        self.assertEqual(imgs, [{"ref": "图片/a.png", "alt": "流程"}])

    def test_extract_nothing_without_prescan(self):
        D.set_pool({})
        md = "## 页\n\n![流程](图片/a.png)\n"
        out_md, imgs = D.extract_images(md)
        self.assertEqual(out_md, md, "没预解析过就一张不抽——老路径行为逐字不变")
        self.assertEqual(imgs, [])


if __name__ == "__main__":
    unittest.main()
