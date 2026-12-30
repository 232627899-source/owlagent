# -*- coding: utf-8 -*-
"""门禁：看图自检（visioncheck·2026-09-23）——线路收到图不报错、图却被悄悄丢掉时，系统要自己认出来。

用户云端真机：一次发了 5 张图 + 1 份提示词文档，AI 两次都回「没看到图片，请补传」。本机实测同一家中转站 17 款模型：
glm-5.3 收到图照常回话（HTTP 200）、却说「看不到图片」，提示词计数里压根没算图——系统原先只认得「型号名是纯文字模型」和
「当场 400 拒收图片」两种，这种悄悄丢图的线路一概当成能看图。本门禁钉死：
  ① 判定：念对数字＝看得到；明说看不到 / 两次念错＝收不到；超时出错答非所问＝拿不准（照今天的样子发图，铁律 0）；
  ② 结论只记「地址#模型」、落盘在应用数据根、按时效过期；拿不准只在内存里记 1 小时；Anthropic 官方通道与总开关关着时不自检；
  ③ 收不到图的主线路：借链里能看图的模型把图转成文字；链里没有就把「图用户确实传了、别叫用户重传、请换能看图的模型」写给模型；
  ④ 看得到 / 拿不准：消息一个字节不动；
  ⑤ 借来代看的模型若回一句「看不到图片」，那不是图的描述——绝不写进正文；
  ⑥ 换到备用线路还带着图：先自检，收不到就发前转文字；主线路在 run_agent 里只看结论、不重复自检。
全程离线：模型调用一律打桩。
"""
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
import urllib.error
import io
from unittest import mock

from owlagent_engine import tools as _tools  # noqa: F401  先加载工具族（引擎模块的既有加载顺序）
from owlagent_engine import agent as A
from owlagent_engine import digest
from owlagent_engine import imagedesc
from owlagent_engine import visioncheck as vc
from owlagent_engine import visiondesc

_IMG = "data:image/png;base64," + "A" * 64


def _prov(model="glm-5.3", base="https://relay.example/v1", typ="openai-compatible"):
    return {"type": typ, "model": model, "baseURL": base, "apiKey": "K"}


class _Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_visioncheck_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_VISION_CHECK": "1", "OWLAGENT_DATA_ROOTS": self.tmp,
                                                  "OWLAGENT_APP_DATA": self.tmp})
        self._env.start()
        vc.forget()
        vc._PENDING.clear()
        self.asked = []  # 每次被问到的 (模型, 图上的数)
        self._num = {}
        orig_img = vc.probe_image

        def _fake_img(n):
            self._num["last"] = n
            return orig_img(n)

        self._img = mock.patch.object(vc, "probe_image", _fake_img)
        self._img.start()

    def tearDown(self):
        self._img.stop()
        self._env.stop()
        vc.forget()
        vc._PENDING.clear()
        A._IMG_REJECT_MEMO.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _answer(self, table):
        """按模型名给自检回话：table[model] 是 "right" / "blind" / "wrong" / 异常 / 任意字符串。"""
        def fake(provider, system, user, images, timeout=180):
            m = provider.get("model")
            n = self._num.get("last")
            self.asked.append((m, n))
            v = table.get(m, "right")
            if isinstance(v, Exception):
                raise v
            if v == "right":
                return "%d" % n
            if v == "blind":
                return "看不到图片"
            if v == "wrong":
                return "%d" % (100 if n != 100 else 101)
            return v
        return mock.patch.object(digest, "_vision_complete", fake)


class TestClassify(unittest.TestCase):
    def test_verdicts(self):
        self.assertEqual(vc.classify("372", 372), "ok")
        self.assertEqual(vc.classify("图里是３７２。", 372), "ok")          # 全角数字
        self.assertEqual(vc.classify("<think>让我看看</think>3 7 2", 372), "ok")
        self.assertEqual(vc.classify("看不到图片", 372), "blind")
        self.assertEqual(vc.classify("抱歉，我没有收到任何图片。", 372), "blind")
        self.assertEqual(vc.classify("I can't see any image here.", 372), "blind")
        self.assertEqual(vc.classify("123", 372), "wrong")
        self.assertEqual(vc.classify("", 372), "unknown")
        self.assertEqual(vc.classify("好的", 372), "unknown")

    def test_long_description_is_not_blind(self):
        """借来的图片描述动辄几百字、里头偶尔有「没有提供图例」——长文绝不当成「看不到」。"""
        desc = "画面是一台白色搬运机器人，正面有触控屏和急停按钮。" * 5 + "图中没有提供图例。"
        self.assertFalse(vc.looks_blind_reply(desc, short_only=True))
        self.assertTrue(vc.looks_blind_reply("抱歉，我看不到图片。", short_only=True))

    def test_probe_image_is_png_data_url(self):
        u = vc.probe_image(372)
        self.assertTrue(u.startswith("data:image/png;base64,"))
        self.assertGreater(len(u), 200)


class TestProbeAndCache(_Base):
    def test_right_answer_ok_and_persisted(self):
        p = _prov("tt-5.6-luna")
        with self._answer({"tt-5.6-luna": "right"}):
            self.assertEqual(vc.check(p), "ok")
        with open(os.path.join(self.tmp, "vision-lines.json"), encoding="utf-8") as f:
            d = json.load(f)
        self.assertEqual(d["https://relay.example/v1#tt-5.6-luna"]["v"], "ok")
        self.assertNotIn("K", json.dumps(d))  # 只记「地址#模型」，绝不落密钥
        vc.forget()  # 内存清掉也认盘上的结论（常驻进程重拉不用再问）
        with self._answer({}):
            self.assertEqual(vc.check(p), "ok")
        self.assertEqual(len(self.asked), 1)

    def test_blind_reply_marks_blind(self):
        with self._answer({"glm-5.3": "blind"}):
            self.assertTrue(vc.is_blind(_prov()))
        self.assertEqual(vc.cached(_prov()), "blind")

    def test_wrong_twice_is_blind_wrong_then_right_is_ok(self):
        with self._answer({"glm-5.3": "wrong"}):
            self.assertEqual(vc.probe(_prov()), "blind")
        self.assertEqual(len(self.asked), 2)  # 念错一次会换个数再问一遍
        vc.forget()
        seq = iter(["wrong", "right"])

        def fake(provider, system, user, images, timeout=180):
            v = next(seq)
            n = self._num["last"]
            return "%d" % n if v == "right" else "%d" % (100 if n != 100 else 101)

        with mock.patch.object(digest, "_vision_complete", fake):
            self.assertEqual(vc.probe(_prov("kimi-k3")), "ok")

    def test_http_vision_reject_is_blind(self):
        body = '{"error":{"message":"unknown variant `image_url`, expected `text`"}}'
        err = urllib.error.HTTPError("http://x", 400, "Bad Request", {}, io.BytesIO(body.encode("utf-8")))
        with self._answer({"glm-5.3": err}):
            self.assertEqual(vc.probe(_prov()), "blind")

    def test_network_error_is_unknown_memory_only(self):
        """出错＝拿不准：照今天的样子发图；只在内存里记 1 小时（别每轮白等），绝不落盘。"""
        with self._answer({"op-5": urllib.error.URLError("timed out")}):
            self.assertEqual(vc.check(_prov("op-5")), "unknown")
            self.assertFalse(vc.is_blind(_prov("op-5")))
        self.assertEqual(len(self.asked), 1)  # 第二次直接用内存里的「拿不准」，不再白问
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "vision-lines.json")))

    def test_expired_verdict_is_rechecked(self):
        p = _prov()
        with self._answer({"glm-5.3": "blind"}):
            vc.check(p)
        vc._MEM[vc.line_key(p)]["at"] = time.time() - vc._TTL_BLIND - 5
        with open(os.path.join(self.tmp, "vision-lines.json"), "w", encoding="utf-8") as f:
            json.dump({vc.line_key(p): {"v": "blind", "at": time.time() - vc._TTL_BLIND - 5}}, f)
        with self._answer({"glm-5.3": "right"}):
            self.assertEqual(vc.check(p), "ok")  # 过了复查期：中转站改好了就认回来
        self.assertEqual(len(self.asked), 2)

    def test_native_vision_channel_and_switch_skip(self):
        with self._answer({}):
            self.assertEqual(vc.check(_prov("claude-opus-5-5", typ="anthropic")), "ok")
            with mock.patch.dict(os.environ, {"OWLAGENT_VISION_CHECK": "0"}):
                self.assertEqual(vc.check(_prov()), "ok")
        self.assertEqual(self.asked, [])

    def test_slow_probe_does_not_block_past_wait(self):
        """自检慢：调用方最多等 wait_s，到点回「拿不准」照常发图；自检在后台跑完照样记下结论。"""
        gate = threading.Event()

        def slow(provider, system, user, images, timeout=180):
            gate.wait(5)
            return "看不到图片"

        with mock.patch.object(digest, "_vision_complete", slow):
            t0 = time.time()
            self.assertEqual(vc.check(_prov(), wait_s=0.05), "unknown")
            self.assertLess(time.time() - t0, 2)
            gate.set()
            for _ in range(100):
                if vc.cached(_prov()) == "blind":
                    break
                time.sleep(0.02)
        self.assertEqual(vc.cached(_prov()), "blind")

    def test_same_line_probed_once_concurrently(self):
        calls = []
        gate = threading.Event()

        def slow(provider, system, user, images, timeout=180):
            calls.append(1)
            gate.wait(5)
            return "%d" % self._num["last"]

        with mock.patch.object(digest, "_vision_complete", slow):
            out = []
            ts = [threading.Thread(target=lambda: out.append(vc.check(_prov("m1"), wait_s=3))) for _ in range(3)]
            for t in ts:
                t.start()
            time.sleep(0.2)
            gate.set()
            for t in ts:
                t.join(5)
        self.assertEqual(len(calls), 1)
        self.assertEqual(out, ["ok", "ok", "ok"])


class TestTextonlyIntegration(_Base):
    def _msgs(self, n=5):
        return [{"role": "user", "content": "帮我生成5张电商主图", "images": [_IMG] * n,
                 "imageNames": ["图%d.jpg" % (i + 1) for i in range(n)]}]

    def test_blind_main_line_borrows_vision_model(self):
        """主线路收不到图、链里有能看图的模型 → 借它逐张转成文字，写明是哪条线路收不到。"""
        msgs = self._msgs()
        status = []
        with self._answer({"glm-5.3": "blind", "tt-5.6-luna": "right"}), \
                mock.patch.object(digest, "_vision_describe", lambda chain, s, u, imgs, status_cb=None: "一台白色搬运机器人"):
            n = imagedesc.describe_images_for_textonly([_prov(), _prov("tt-5.6-luna")], msgs, status_cb=status.append)
        self.assertEqual(n, 5)
        self.assertEqual(msgs[0]["images"], [])
        c = msgs[0]["content"]
        self.assertIn("帮我生成5张电商主图", c)
        self.assertIn("「glm-5.3」这条线路收不到图片", c)
        self.assertIn("「tt-5.6-luna」", c)
        self.assertIn("【图5】一台白色搬运机器人", c)
        self.assertTrue(any("收不到图片" in s and "不是你没传" in s for s in status))

    def test_blind_and_no_vision_model_tells_model_not_to_ask_reupload(self):
        """链里一个能看图的都没有 → 说明写透：图确实传了、别叫用户重传、请换能看图的模型；绝不编造。"""
        msgs = self._msgs()
        status = []
        with self._answer({"glm-5.3": "blind"}):
            n = imagedesc.describe_images_for_textonly([_prov()], msgs, status_cb=status.append)
        self.assertEqual(n, 0)
        self.assertEqual(msgs[0]["images"], [])
        c = msgs[0]["content"]
        for must in ("确实附带了 5 张图片", "图1.jpg", "图5.jpg", "不用重新上传", "换一个能看图的模型", "绝不要编造"):
            self.assertIn(must, c)
        self.assertTrue(any("换一个能看图的模型" in s for s in status))

    def test_ok_or_unknown_line_untouched(self):
        """看得到 / 拿不准：消息一个字节不动（铁律 0：绝不因为自检把能看图的线路降级）。"""
        for verdict in ("right", urllib.error.URLError("x")):
            vc.forget()
            msgs = self._msgs(2)
            before = json.dumps(msgs, ensure_ascii=False)
            with self._answer({"tt-5.6-luna": verdict}):
                n = imagedesc.describe_images_for_textonly([_prov("tt-5.6-luna")], msgs)
            self.assertEqual(n, 0)
            self.assertEqual(json.dumps(msgs, ensure_ascii=False), before)

    def test_no_images_no_probe(self):
        msgs = [{"role": "user", "content": "你好"}]
        with self._answer({}):
            imagedesc.describe_images_for_textonly([_prov()], msgs)
        self.assertEqual(self.asked, [])


class TestBorrowGuard(_Base):
    def test_pick_excludes_known_blind(self):
        vc.remember(_prov(), "blind")
        picked = visiondesc.pick_vision_providers([_prov(), _prov("tt-5.6-luna")])
        self.assertEqual([p["model"] for p in picked], ["tt-5.6-luna"])

    def test_borrowed_blind_reply_is_not_a_description(self):
        with self._answer({"tt-5.6-luna": "right"}), \
                mock.patch.object(digest, "_vision_describe", lambda chain, s, u, imgs, status_cb=None: "抱歉，我看不到图片。"):
            out = visiondesc.images_to_text([_prov("tt-5.6-luna")], [_IMG, _IMG])
        self.assertEqual(out, [None, None])

    def test_borrow_skips_blind_head_by_probe(self):
        used = []

        def desc(chain, s, u, imgs, status_cb=None):
            used.append(chain[0]["model"])
            return "一台机器人"

        with self._answer({"glm-5.3": "blind", "kimi-k3": "right"}), mock.patch.object(digest, "_vision_describe", desc):
            out = visiondesc.images_to_text([_prov("glm-5.3"), _prov("kimi-k3")], [_IMG])
        self.assertEqual(out, ["一台机器人"])
        self.assertEqual(used, ["kimi-k3"])


class _FakeRunOne:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def __call__(self, provider, system_text, user_messages, **kw):
        self.calls.append((provider.get("model"), any((m.get("role") or "user") == "user" and m.get("images")
                                                      for m in user_messages or [])))
        kind, payload = self.outcomes[min(len(self.calls) - 1, len(self.outcomes) - 1)]
        if kind == "raise":
            raise payload
        return iter(payload)


class TestRunAgentFallbackLine(_Base):
    def setUp(self):
        super().setUp()
        self._orig_run_one = A._run_one
        self._orig_sys = A.build_system_prompt
        A.build_system_prompt = lambda **k: "SYS"
        A._IMG_REJECT_MEMO.clear()

    def tearDown(self):
        A._run_one = self._orig_run_one
        A.build_system_prompt = self._orig_sys
        super().tearDown()

    def test_blind_fallback_line_gets_text_not_images(self):
        """主线路断了换到备用线路、还带着图：备用线路先自检，收不到就发前转文字；主线路只看结论、不在这里自检。"""
        fake = _FakeRunOne([
            ("raise", A._Recoverable("连接断了")),
            ("yield", [{"type": "text", "text": "好的"}]),
        ])
        A._run_one = fake
        msgs = [{"role": "user", "content": "看图", "images": [_IMG]}]
        with self._answer({"glm-5.3": "blind"}):
            events = list(A.run_agent([_prov("tt-5.6-luna"), _prov("glm-5.3")], msgs))
        self.assertEqual(fake.calls, [("tt-5.6-luna", True), ("glm-5.3", False)])
        self.assertEqual([m for m, _ in self.asked], ["glm-5.3"])  # 主线路没在 run_agent 里被自检
        self.assertTrue(any(e.get("type") == "status" and "看不了图片" in e.get("text", "") for e in events))
        self.assertIn("看图", msgs[0]["content"])

    def test_ok_fallback_line_keeps_images(self):
        fake = _FakeRunOne([
            ("raise", A._Recoverable("连接断了")),
            ("yield", [{"type": "text", "text": "好的"}]),
        ])
        A._run_one = fake
        msgs = [{"role": "user", "content": "看图", "images": [_IMG]}]
        with self._answer({"kimi-k3": "right"}):
            list(A.run_agent([_prov("tt-5.6-luna"), _prov("kimi-k3")], msgs))
        self.assertEqual(fake.calls, [("tt-5.6-luna", True), ("kimi-k3", True)])
        self.assertEqual(msgs[0]["images"], [_IMG])


if __name__ == "__main__":
    unittest.main()
