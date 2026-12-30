# -*- coding: utf-8 -*-
"""看图 / 3D / 试运行的「说清楚」（2026-09-25·自检 F-25 / F-24 / F-12 / F-26）。

报告：① 能力总览里没有「识图」这一项，读图时谁在看图、改没改成功都确认不了；链头是纯文本模型时读图直接说「不识图」，
备用链里明明有能看图的；② 3D 配的是只认图的款，模型要先交一次文生 3D 被拒才知道；③ 试运行只说「密钥是否有效要真调才知道」。
钉的是：
  ① 看图调用把能看图的线路排前面，其余照旧垫后一条不少；结果带上看图的模型名；
  ② 读图回执写明识图模型（缓存复用也写）；链头纯文本、备用链有能看图的 → 照样读得出；
  ③ 3D 配的是只认图的款 → 工具说明末尾说清；支持文字生成 → 说明逐字节不变；
  ④ 试运行转述最近一次密钥巡检的结论（能连通 / 被拒 / 没连上三种，不转原始报错）；没巡检过 → 回执逐字节不变。
"""
import io
import os
import shutil
import tempfile
import time
import unittest

from owlagent_engine import digest, tools  # 先 tools：引擎模块互相引用，反过来先导子模块会循环导入
from owlagent_engine import mediatools as M
from owlagent_engine import pdfops

TEXT_ONLY = {"type": "openai-compatible", "baseURL": "http://127.0.0.1:1/v1", "model": "deepseek-chat", "apiKey": "x"}
VISION = {"type": "openai-compatible", "baseURL": "http://127.0.0.1:2/v1", "model": "doubao-1.5-vision-pro", "apiKey": "y"}


def _png(w=320, h=200):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (w, h), "white").save(buf, format="PNG")
    return buf.getvalue()


class VisionOrderTest(unittest.TestCase):
    def setUp(self):
        self._vc = digest._vision_complete
        self.calls = []

    def tearDown(self):
        digest._vision_complete = self._vc

    def test_1_能看图的排前面_结果带模型名(self):
        def fake(p, system, user, urls, timeout):
            self.calls.append(p["model"])
            return "图里写着：报价十二万"

        digest._vision_complete = fake
        out = digest._vision_describe([TEXT_ONLY, VISION], "s", "u", ["data:image/png;base64,AA"])
        self.assertEqual(self.calls, ["doubao-1.5-vision-pro"], "纯文本款排在后面：图先交给能看图的，不白挨一次拒收")
        self.assertEqual(out, "图里写着：报价十二万")
        self.assertEqual(getattr(out, "model", ""), "doubao-1.5-vision-pro", "结果带上是哪个模型看的")

    def test_2_其余照旧垫后一条不少(self):
        def fake(p, system, user, urls, timeout):
            self.calls.append(p["model"])
            if p is VISION:
                raise RuntimeError("HTTP 500 服务侧出错")
            return "纯文本款居然也答了"

        digest._vision_complete = fake
        out = digest._vision_describe([TEXT_ONLY, VISION], "s", "u", ["data:image/png;base64,AA"])
        self.assertEqual(self.calls, ["doubao-1.5-vision-pro", "deepseek-chat"], "判断失误也不少试一条")
        self.assertEqual(getattr(out, "model", ""), "deepseek-chat")


class ReadImageReceiptTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_visrcpt_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._old = (tools._CHAT_PROVIDERS, tools._ALLOW_FS_READ)
        self._vc = digest._vision_complete
        tools.set_fs_read(True)
        for c in (tools._READ_SERVED, tools._IMG_VISION_CACHE, tools._FAIL_STREAK, tools._FILE_STATE):
            c.clear()
        with open(os.path.join(self._tmp, "报价.png"), "wb") as fh:
            fh.write(_png())

    def tearDown(self):
        tools._CHAT_PROVIDERS = self._old[0]
        tools.set_fs_read(self._old[1])
        digest._vision_complete = self._vc
        for c in (tools._READ_SERVED, tools._IMG_VISION_CACHE, tools._FAIL_STREAK, tools._FILE_STATE):
            c.clear()
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self._tmp, ignore_errors=True)

    @staticmethod
    def _text(out):
        return out.get("text") if isinstance(out, dict) else out

    def test_3_回执写明识图模型_复读也写(self):
        tools._CHAT_PROVIDERS = [VISION]
        digest._vision_complete = lambda p, s, u, urls, t: "图里写着：报价十二万"
        first = self._text(tools.tool_read_file({"path": "报价.png"}))
        self.assertIn("【文件：报价.png｜图片·已识图读取｜识图模型：doubao-1.5-vision-pro】", first)
        self.assertIn("报价十二万", first)
        again = self._text(tools.tool_read_file({"path": "报价.png"}))
        self.assertIn("｜识图模型：doubao-1.5-vision-pro", again, "缓存复用那一份也写明是谁看的")
        self.assertIn("复用", again)

    def test_4_链头纯文本_备用链有能看图的照样读得出(self):
        tools._CHAT_PROVIDERS = [TEXT_ONLY, VISION]
        self.assertEqual(pdfops._ocr_backend(), "chat", "备用链里有能看图的：不再一口回「当前模型不识图」")
        seen = []
        digest._vision_complete = lambda p, s, u, urls, t: (seen.append(p["model"]), "借来看的：合同第三页")[1]
        out = self._text(tools.tool_read_file({"path": "报价.png"}))
        self.assertIn("合同第三页", out)
        self.assertIn("识图模型：doubao-1.5-vision-pro", out, "借的是谁如实写明")
        self.assertEqual(seen, ["doubao-1.5-vision-pro"])

    def test_5_整条链都不能看图照旧如实说(self):
        tools._CHAT_PROVIDERS = [TEXT_ONLY]
        self.assertEqual(pdfops._ocr_backend(), "none")
        out = self._text(tools.tool_read_file({"path": "报价.png"}))
        self.assertIn("当前对话模型不识图", out)


class ThreedDescTest(unittest.TestCase):
    def setUp(self):
        self._g = tools._THREED_GEN

    def tearDown(self):
        tools._THREED_GEN = self._g

    @staticmethod
    def _desc():
        return next(s["function"]["description"] for s in tools.tool_specs_openai() if s["function"]["name"] == "make_3d")

    def test_6_只认图的款事先说清_支持文字的逐字节不变(self):
        tools.set_threed_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "model": "doubao-seed3d-2-0", "apiKey": "k"})
        d = self._desc()
        self.assertIn("当前配的 3D 模型只支持拿图做 3D", d)
        self.assertEqual(d, next(s["description"] for s in tools.tool_specs_responses() if s["name"] == "make_3d"),
                         "两种接口格式同一处说明")
        tools.set_threed_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "model": "hyper3d-gen2", "apiKey": "k"})
        names = {n for n, t in tools.TOOLS.items() if tools._gate_ok(t) and n not in tools._DISABLED_TOOLS}
        self.assertEqual(self._desc(), tools.trim_tool_desc("make_3d", tools.TOOLS["make_3d"]["description"], names),
                         "支持文字生成的款：说明逐字节不变")


class DryRunKeyCheckTest(unittest.TestCase):
    def setUp(self):
        self._g = tools._IMAGE_GEN

    def tearDown(self):
        tools._IMAGE_GEN = self._g

    def _run(self, kc):
        cfg = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "tt-image-2.5", "providerName": "中转站"}
        if kc is not None:
            cfg["keyCheck"] = kc
        tools._IMAGE_GEN = cfg
        return M.paid_dry_run("make_image", {"prompt": "猫", "dry_run": True})

    def test_7_转述最近一次巡检_三种结论(self):
        now = time.time() * 1000
        ok = self._run({"ok": True, "keyInvalid": False, "at": now - 5 * 60000})
        self.assertIn("· 密钥：5 分钟前的巡检能连通", ok)
        self.assertIn("眼下连不连得通、余额够不够，要真调时才知道", ok)
        bad = self._run({"ok": False, "keyInvalid": True, "at": now - 3 * 3600000})
        self.assertIn("约 3 小时前的巡检被对方拒了", bad)
        self.assertIn("密钥和模型列表访问权限", bad)
        self.assertIn("实际调用能否成功还要单独确认", bad)
        self.assertNotIn("密钥失效", bad)
        self.assertIn("最近一次巡检只检查了模型列表", bad)
        self.assertIn("真调可能产生费用", bad)
        self.assertNotIn("多半会失败", bad)
        self.assertNotIn("核对或换密钥", bad)
        down = self._run({"ok": False, "keyInvalid": False, "at": now - 60000, "error": "getaddrinfo ENOTFOUND api.secret-host.example"})
        self.assertIn("巡检未能确认连接。请检查网络、接入地址和服务状态", down)
        self.assertNotIn("密钥失效", down)
        self.assertNotIn("核对密钥", down)
        self.assertNotIn("secret-host", down, "原始报错里可能带接口地址：绝不转述")

    def test_8_没巡检过回执逐字节不变(self):
        out = self._run(None)
        self.assertNotIn("密钥：", out)
        self.assertIn("试运行不联网——密钥是否有效、余额够不够，要真调时才知道。", out)
        self.assertEqual(out, self._run({"at": "不是数字"}), "巡检结果认不出 → 当没有")


if __name__ == "__main__":
    unittest.main()
