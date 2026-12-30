# -*- coding: utf-8 -*-
"""PPT 背景图逐张落盘缓存（2026-08-27·用户真机痛点「做一两小时 PPT 中断全白费」）行为测试：
命中（二次调用 mock 仅 1 次·bytes 相等）/ 换 model·style 不命中 / 模拟重启直接复用 / TTL 到期淘汰 /
总量上限旧→新淘汰 / _CTX=None 零回归 / 目录不可写不影响生图 / 8KB 字节级边界（8191 miss·8192 命中）/ 换通道不共享 /
同 key 12 线程并发原子落位 / 各 key 2 线程并发文件齐全。
纯文件操作 + monkeypatch 生图函数（离线·零网络）。"""
import os
import shutil
import stat
import tempfile
import time
import unittest
from unittest import mock

from owlagent_engine import ppt_assets

_FAKE_PNG = b"\x89PNG\r\n\x1a\n" + b"A" * 20000  # ≥8KB 门槛·PNG 魔数
_FAKE_JPG = b"\xff\xd8\xff" + b"B" * 20000


def _mk_ctx(model="test-model"):
    return {"type": "openai", "baseURL": "https://x.test", "apiKey": "k", "model": model}


class BaseCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owl-pptcache-")
        self._orig_managed = ppt_assets._cache_dir  # 保存原始引用（不依赖 fsafety）
        # 把 _cache_dir 重定向到临时目录（monkeypatch 函数本身——它在模块内被直接调用）
        ppt_assets._cache_dir = lambda: self.tmp
        ppt_assets.set_context(_mk_ctx())
        ppt_assets._cache_swept.clear()  # 每个测试重置 sweep 标记

    def tearDown(self):
        ppt_assets._cache_dir = self._orig_managed
        ppt_assets.set_context(None)
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestCacheHitMiss(BaseCacheTest):

    def test_hit_second_call_skips_model(self):
        """命中：mock 生图函数只调 1 次；二次调用 bytes 相等且不再调模型。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]) as gen:
            d1 = ppt_assets._generate("prompt-A")
            self.assertIsNotNone(d1)
            self.assertEqual(gen.call_count, 1)
            d2 = ppt_assets._generate("prompt-A")
            self.assertEqual(gen.call_count, 1, "第二次命中缓存·不再调模型")
            self.assertEqual(d1, d2, "bytes 逐字节相等")

    def test_different_prompt_misses(self):
        """不同 prompt → 不同 key → 不命中，各自调模型。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]) as gen:
            ppt_assets._generate("prompt-A")
            ppt_assets._generate("prompt-B")
            self.assertEqual(gen.call_count, 2)

    def test_different_model_misses(self):
        """换模型 → 缓存键变了 → 不命中。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]) as gen:
            ppt_assets._generate("prompt-A")
            ppt_assets.set_context(_mk_ctx(model="other-model"))
            ppt_assets._generate("prompt-A")
            self.assertEqual(gen.call_count, 2, "换 model 后不命中旧缓存")

    def test_restart_reuses_cache(self):
        """模拟重启：清 _CTX 再 set → 直接复用缓存（不调模型）。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]) as gen:
            d1 = ppt_assets._generate("prompt-A")
            self.assertEqual(gen.call_count, 1)
        # 模拟引擎重启（每消息一进程）
        ppt_assets.set_context(None)
        ppt_assets.set_context(_mk_ctx())
        ppt_assets._cache_swept.clear()
        with mock.patch("owlagent_engine.image.generate_image") as gen2:
            d2 = ppt_assets._generate("prompt-A")
            gen2.assert_not_called()
            self.assertEqual(d1, d2)


class TestCacheCleanup(BaseCacheTest):

    def test_ttl_expiry(self):
        """backdate mtime → TTL 到期，下次 sweep 删掉。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]):
            ppt_assets._generate("prompt-old")
        # 找到缓存文件、backdate 到 25h 前
        files = [f for f in os.listdir(self.tmp) if not f.startswith(".tmp")]
        self.assertEqual(len(files), 1)
        fp = os.path.join(self.tmp, files[0])
        old = time.time() - 25 * 3600
        os.utime(fp, (old, old))
        ppt_assets._cache_swept.clear()
        ppt_assets._cache_sweep()
        self.assertFalse(os.path.exists(fp), "TTL 到期被删")

    def test_size_cap_evicts_oldest_first(self):
        """总量超上限 → 按旧→新淘汰（旧先删）。"""
        now = time.time()
        for i in range(5):
            fp = os.path.join(self.tmp, f"fake{i}.png")
            with open(fp, "wb") as f:
                f.write(b"X" * 200000)  # 每张 ~200KB
            os.utime(fp, (now - (5 - i) * 60, now - (5 - i) * 60))  # fake0 最旧
        ppt_assets._CACHE_MAX_BYTES = 600000  # 3 张的量
        try:
            ppt_assets._cache_swept.clear()
            ppt_assets._cache_sweep()
            remaining = sorted(f for f in os.listdir(self.tmp) if not f.startswith(".tmp"))
            self.assertFalse(os.path.exists(os.path.join(self.tmp, "fake0.png")), "最旧先删")
            self.assertTrue(os.path.exists(os.path.join(self.tmp, "fake4.png")), "最新保留")
        finally:
            ppt_assets._CACHE_MAX_BYTES = 512 * 1024 * 1024


class TestCacheRobustness(BaseCacheTest):

    def test_no_ctx_returns_none(self):
        """_CTX=None → 直接 None（零回归）。"""
        ppt_assets.set_context(None)
        with mock.patch("owlagent_engine.image.generate_image") as gen:
            result = ppt_assets._generate("any")
            gen.assert_not_called()
            self.assertIsNone(result)

    def test_unwritable_dir_still_generates(self):
        """目录不可写 → 缓存写入全吞，生图照常返回。"""
        ppt_assets._cache_dir = lambda: ""  # 目录获取失败
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]):
            d = ppt_assets._generate("prompt-X")
            self.assertIsNotNone(d, "缓存不可用不影响生图")
            self.assertEqual(d, _FAKE_PNG)

    def test_tiny_file_is_miss(self):
        """<8KB 坏文件 → 视为 miss，重新调模型。"""
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]):
            ppt_assets._generate("prompt-tiny")
        # 找到缓存文件、替换成 <8KB 的坏文件
        files = [f for f in os.listdir(self.tmp) if not f.startswith(".tmp")]
        self.assertTrue(files)
        fp = os.path.join(self.tmp, files[0])
        with open(fp, "wb") as f:
            f.write(b"tiny")
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": __import__("base64").b64encode(_FAKE_PNG).decode()}]) as gen:
            d = ppt_assets._generate("prompt-tiny")
            self.assertEqual(gen.call_count, 1, "坏文件不命中→重新调模型")
            self.assertIsNotNone(d)

    def test_boundary_8191_miss_8192_hit(self):
        """8KB 门槛的**字节级边界**：8191 字节＝坏文件 miss（照常调模型）；8192 字节＝命中（不再调模型）。"""
        import base64
        key = ppt_assets._cache_key("prompt-bnd", "test-model", "openai")
        fp = os.path.join(self.tmp, key + ".png")
        b64png = base64.b64encode(_FAKE_PNG).decode()
        # 8191：恰差一字节 → miss
        with open(fp, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + b"C" * (8192 - 8 - 1))
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": b64png}]) as gen:
            d = ppt_assets._generate("prompt-bnd")
            self.assertEqual(gen.call_count, 1, "8191 字节视为坏文件→miss→重新生图")
            self.assertEqual(d, _FAKE_PNG)
        # 8192：恰好过线 → 命中
        with open(fp, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + b"C" * (8192 - 8))
        with mock.patch("owlagent_engine.image.generate_image", return_value=[{"b64": b64png}]) as gen:
            d2 = ppt_assets._generate("prompt-bnd")
            self.assertEqual(gen.call_count, 0, "8192 字节过线→命中→不调模型")
            self.assertEqual(len(d2 or b""), 8192, "读回的正是缓存里的那份")

    def test_style_flows_into_key(self):
        """「换 style 不命中旧缓存」的机制保证：style 变 → _bg_prompt 真变 → 缓存键变（钉住文档宣称）。"""
        pa = ppt_assets._bg_prompt("bg", "油画质感厚重")
        pb = ppt_assets._bg_prompt("bg", "科技未来蓝紫")
        self.assertNotEqual(pa, pb, "不同 style 要产出不同提示词")
        self.assertNotEqual(ppt_assets._cache_key(pa, "test-model", "openai"),
                            ppt_assets._cache_key(pb, "test-model", "openai"),
                            "提示词不同 → 缓存键不同 → 旧缓存自然不命中")

    def test_different_channel_misses(self):
        """同名模型走不同通道类型 → 出图尺寸口径不同 → 键不同、绝不错共享。"""
        a = ppt_assets._cache_key("prompt-same", "gpt-image-x", "anthropic")
        b = ppt_assets._cache_key("prompt-same", "gpt-image-x", "openai")
        self.assertNotEqual(a, b, "通道类型进键：换服务商/换通道类型不命中旧缓存")


class TestCacheConcurrency(BaseCacheTest):

    def test_concurrent_writes_all_intact(self):
        """2 线程并发各 key：所有文件齐全、无半份/无缺失。"""
        import concurrent.futures as cf
        import base64

        prompts = [f"concurrent-{i}" for i in range(6)]
        with mock.patch("owlagent_engine.image.generate_image",
                        return_value=[{"b64": base64.b64encode(_FAKE_PNG).decode()}]):
            with cf.ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(ppt_assets._generate, prompts))
        self.assertTrue(all(r is not None for r in results), "全部成功")
        files = [f for f in os.listdir(self.tmp) if not f.startswith(".tmp")]
        self.assertEqual(len(files), 6, "6 个 key 各一个文件")
        for f in files:
            fp = os.path.join(self.tmp, f)
            self.assertGreaterEqual(os.path.getsize(fp), ppt_assets._CACHE_MIN_BYTES, f"文件完整：{f}")
        # 再读一遍全命中
        for p in prompts:
            self.assertIsNotNone(ppt_assets._generate(p))

    def test_same_key_concurrent_writes_one_intact_file(self):
        """同 key 并发写（此前只测了不同 key）：12 线程同一 prompt 抢生图抢落盘——
        终态恰好一个完整缓存文件、零 .tmp 残留、每个线程都拿到有效 bytes（os.replace 原子性真验）。"""
        import base64
        import threading

        lock = threading.Lock()
        counter = {"n": 0}

        def fake_gen(*a, **k):
            with lock:
                counter["n"] += 1
                n = counter["n"]
            payload = _FAKE_PNG + bytes([n % 256]) * 64  # 每线程略不同·都 ≥8KB 带 PNG 魔数
            return [{"b64": base64.b64encode(payload).decode()}]

        results = []
        with mock.patch("owlagent_engine.image.generate_image", side_effect=fake_gen):
            ts = [threading.Thread(target=lambda: results.append(ppt_assets._generate("prompt-same")))
                  for _ in range(12)]
            for t in ts:
                t.start()
            for t in ts:
                t.join()
        self.assertTrue(all(r for r in results), "12 线程全部拿到有效 bytes（读 miss→生图→写，无一线程被竞态坑）")
        leftovers = [f for f in os.listdir(self.tmp) if f.startswith(".tmp")]
        self.assertEqual(leftovers, [], "零 .tmp 残留")
        files = [f for f in os.listdir(self.tmp) if not f.startswith(".tmp")]
        self.assertEqual(len(files), 1, "同 key 只落一个缓存文件（原子覆盖·永无半份）")
        self.assertGreaterEqual(os.path.getsize(os.path.join(self.tmp, files[0])), ppt_assets._CACHE_MIN_BYTES)


if __name__ == "__main__":
    unittest.main()
