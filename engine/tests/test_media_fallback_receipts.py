"""媒体回执写明「服务商 · 型号（协议）」、用的是回落的模型时明说（2026-09-25·自检 F-01 / F-23）。

报告：能力总览写 gpt-image-2、试运行却是 image-01——执行层悄悄回落、谁也没告诉；回执只写协议类型（openai-compatible），
分不清走的是哪家。后端解析时已在连接上带好 providerName / fallback（chat/mediaresolve），这里钉引擎这一侧：
  ① 试运行回执：「中转站 · tt-image-2.5（openai-compatible）」；回落时同一行写明为什么回落；
  ② 真调用回执：回落时第一行明说用的是谁、为什么；没回落 → 回执逐字节不变；
  ③ 回落说明加在成败记账之后：一次失败的调用照样算失败（连败熔断不被这行说明骗过）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from owlagent_engine import mediatools as M  # noqa: E402
from owlagent_engine import tools  # noqa: E402

FB = "「生图」指定的「gpt-image-2」所在服务商已不在（删掉了或共享被收回）"


class MediaFallbackReceiptTest(unittest.TestCase):
    def setUp(self):
        self._old = tools._IMAGE_GEN
        self._exec = tools.TOOLS["make_image"]["execute"]
        tools._FAIL_STREAK.pop("make_image", None)

    def tearDown(self):
        tools._IMAGE_GEN = self._old
        tools.TOOLS["make_image"]["execute"] = self._exec
        tools._FAIL_STREAK.pop("make_image", None)

    def test_1_试运行写服务商显示名与协议(self):
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "tt-image-2.5", "providerName": "中转站"}
        out = M.paid_dry_run("make_image", {"prompt": "猫", "dry_run": True})
        self.assertIn("生图模型：中转站 · tt-image-2.5（openai-compatible）", out)
        self.assertNotIn("回落", out, "用的是指定的那个，不许提回落")
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "tt-image-2.5"}
        self.assertIn("生图模型：tt-image-2.5（openai-compatible）", M.paid_dry_run("make_image", {"prompt": "猫"}), "没带显示名的老连接照旧只写型号（协议）")

    def test_2_试运行回落时同一行写明为什么(self):
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "image-01", "providerName": "MiniMax", "fallback": FB}
        out = M.paid_dry_run("make_image", {"prompt": "猫", "dry_run": True})
        line = next(ln for ln in out.split("\n") if ln.startswith("· 生图模型："))
        self.assertIn("MiniMax · image-01", line)
        self.assertIn("回落：" + FB, line)

    def test_3_真调用回落时第一行明说_没回落逐字节不变(self):
        tools.TOOLS["make_image"]["execute"] = lambda args: "已生成 1 张图片。"
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "image-01", "providerName": "MiniMax", "fallback": FB}
        out, _side = tools.run_tool("make_image", {"prompt": "猫"})
        first = out.split("\n")[0]
        self.assertIn("这次用的是回落的模型 MiniMax · image-01", first)
        self.assertIn(FB, first)
        self.assertIn("已生成 1 张图片。", out)
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "tt-image-2.5", "providerName": "中转站"}
        out2, _ = tools.run_tool("make_image", {"prompt": "猫"})
        self.assertEqual(out2, "已生成 1 张图片。", "没回落时回执一个字都不加")

    def test_4_回落说明不影响成败判定(self):
        def _boom(args):
            raise RuntimeError("接口挂了")
        tools.TOOLS["make_image"]["execute"] = _boom
        tools._IMAGE_GEN = {"type": "openai-compatible", "baseURL": "https://x/v1", "model": "image-01", "providerName": "MiniMax", "fallback": FB}
        out, side = tools.run_tool("make_image", {"prompt": "猫"})
        self.assertTrue(side.get("error"), "执行抛错照旧判失败")
        # 只靠回执开头的字认失败的那种（没有 side.error）：回落说明要是加在成败记账之前，开头就不是失败话术了、这次失败会被漏记
        tools._FAIL_STREAK.pop("make_image", None)
        tools.TOOLS["make_image"]["execute"] = lambda args: "工具执行出错：接口挂了"
        tools.run_tool("make_image", {"prompt": "猫"})
        self.assertGreaterEqual(tools._FAIL_STREAK.get("make_image", {}).get("n", 0), 1, "回执前加了回落说明，失败照样记进连败账")


if __name__ == "__main__":
    unittest.main()
