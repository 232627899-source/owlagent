# -*- coding: utf-8 -*-
"""抠图也能试运行（2026-09-27 云端自检 F-12：五件花钱的媒体工具都能 dry_run，唯独抠图没有这个口子，「先看看」的流程到抠图就断）。钉死：
① 两件抠图工具的说明书里有 dry_run；
② 批量抠图试运行：说清会处理哪几张、结果写到哪、哪几张会盖掉以前的结果——不抠、不建「抠图」文件夹、不写任何文件；
③ 单张抠图试运行：说清抠的是哪一张；没图 / 张数不够时与真做同一句；
④ 不算花钱工具（不触发「要花钱的先问一句」那一组）。全程临时目录、离线。"""
import base64
import io
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine.mediatools import PAID_DRY_RUN_TOOLS  # noqa: E402


def _png():
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (255, 255, 255)).save(buf, "PNG")
    return buf.getvalue()


class TestCutoutDryRun(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="oa_cutout_dry_"))
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)
        os.environ["OWLAGENT_APP_DATA"] = str(self.tmp / "_app")
        self._imgs, self._src = list(tools._CONV_IMAGES), tools._VIDEO_SOURCE
        tools._CONV_IMAGES.clear()
        tools._VIDEO_SOURCE = None

    def tearDown(self):
        tools._CONV_IMAGES[:] = self._imgs
        tools._VIDEO_SOURCE = self._src
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _run(name, args):
        out = tools.run_tool(name, args)
        return out[0] if isinstance(out, tuple) else out

    def test_schemas_offer_dry_run_and_they_are_not_paid_tools(self):
        for n in ("cutout_image", "cutout_batch"):
            self.assertIn("dry_run", tools.TOOLS[n]["parameters"]["properties"], n)
            self.assertNotIn(n, PAID_DRY_RUN_TOOLS, "本机抠图不算花钱工具")

    def test_batch_dry_run_lists_what_would_happen_and_writes_nothing(self):
        folder = self.tmp / "assets"
        folder.mkdir()
        (folder / "立绘甲.png").write_bytes(_png())
        (folder / "立绘乙.jpg").write_bytes(_png())
        (folder / "说明.txt").write_text("不是图", encoding="utf-8")
        text = self._run("cutout_batch", {"dir": str(folder), "dry_run": True})
        self.assertIn("【试运行·抠图】", text)
        self.assertIn("2 张图片", text)
        self.assertIn("立绘甲.png", text)
        self.assertIn(str(folder / "抠图"), text)
        self.assertFalse((folder / "抠图").exists(), "试运行不建文件夹")
        (folder / "抠图").mkdir()
        (folder / "抠图" / "立绘甲-抠图.png").write_bytes(_png())
        again = self._run("cutout_batch", {"dir": str(folder), "dry_run": "true"})
        self.assertIn("其中 1 张以前抠过，会被这次的结果盖掉", again)
        self.assertEqual(sorted(p.name for p in (folder / "抠图").iterdir()), ["立绘甲-抠图.png"], "一个文件都没多写")

    def test_single_image_dry_run(self):
        self.assertIn("还没有可抠的图", self._run("cutout_image", {"dry_run": True}))
        b64 = base64.b64encode(_png()).decode()
        tools._CONV_IMAGES.extend([{"b64": b64, "mime": "image/png"}, {"b64": b64, "mime": "image/png"}])
        text = self._run("cutout_image", {"index": 2, "dry_run": True})
        self.assertIn("第 2 张图", text)
        self.assertIn("本对话一共只有 2 张图——没有第 3 张", self._run("cutout_image", {"index": 3, "dry_run": True}))


if __name__ == "__main__":
    unittest.main()
