# -*- coding: utf-8 -*-
"""门禁：火山方舟视频「接入地址」归一——照 API 文档把完整端点整段填进来也能用，绝不把 /contents/generations/tasks 拼两遍。

真机线索（用户 2026-07-02）：他自配生图/视频/声音模型时「接入地址」习惯填**完整端点**。生图那条已修
（image._openai_images_base + 后端 normalizeBaseURL），但火山方舟视频这条老路当时漏了：generate_video 里
`base = base_url.rstrip("/")` 只去尾斜杠、不削端点后缀，于是完整端点会被拼成
.../contents/generations/tasks/contents/generations/tasks → 建任务 404、出片失败（与生图两遍同一类坑）。

本门禁钉死 video._volces_tasks_base 归一 + generate_video 真实建任务 URL：
  ① 填**完整端点** → 削回基地址再拼，最终建任务 URL 只有一段、不翻倍；
  ② 填**基地址** → 照常拼（不回归）；
  ③ 首尾空白 + 末尾斜杠都容错（真机粘贴常带）。

全程离线：把 build_opener 换成假 opener，建任务回一段「没有任务 id」的 JSON 让流程当场停下，
只捕获建任务 URL 断言——不真联网、不进轮询 sleep、不走下载。灵刻地址另有 test_lingke 覆盖（走它家 /media/generate）。
"""
import unittest

from owlagent_engine import video


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _CaptureOpener:
    """捕获 generate_video 真正发出的建任务 URL（不联网）；回一段没有任务 id 的 JSON 让流程立即停下。"""

    def __init__(self):
        self.urls = []

    def open(self, req, timeout=None):
        self.urls.append(req.full_url)
        return _FakeResp(b"{}")  # 无 id → generate_video 走到 `if not tid: raise`，只留下建任务 URL 供断言


_VOLCES = "https://ark.cn-beijing.volces.com/api/v3"
_ENDPOINT = _VOLCES + "/contents/generations/tasks"


class TestVolcesTasksBase(unittest.TestCase):
    def test_strips_full_endpoint(self):
        self.assertEqual(video._volces_tasks_base(_ENDPOINT), _VOLCES)

    def test_base_only_unchanged(self):
        self.assertEqual(video._volces_tasks_base(_VOLCES), _VOLCES)

    def test_tolerates_whitespace_and_trailing_slash(self):
        self.assertEqual(video._volces_tasks_base("  " + _ENDPOINT + "/  "), _VOLCES)


class TestGenerateVideoURL(unittest.TestCase):
    def setUp(self):
        self.opener = _CaptureOpener()
        self._orig = video.build_opener
        video.build_opener = lambda url, *a: self.opener

    def tearDown(self):
        video.build_opener = self._orig

    def _fire(self, base):
        # 建任务回「无 id」→ generate_video 走到 `if not tid: raise` 当场停；此前已捕获建任务 URL。
        with self.assertRaises(RuntimeError):
            video.generate_video(base, "KEY", "doubao-seedance-1.5-pro", "一只奔跑的猫")

    def test_full_endpoint_not_doubled(self):
        """填了完整端点 → 建任务 URL 只有一段 /contents/generations/tasks，绝不翻倍。"""
        self._fire(_ENDPOINT)
        self.assertEqual(self.opener.urls[0], _ENDPOINT)
        self.assertNotIn("tasks/contents/generations/tasks", self.opener.urls[0])

    def test_base_only_still_works(self):
        """填基地址 → 照旧拼出正确端点（不回归）。"""
        self._fire(_VOLCES)
        self.assertEqual(self.opener.urls[0], _ENDPOINT)

    def test_whitespace_and_trailing_slash(self):
        self._fire("  " + _ENDPOINT + "/  ")
        self.assertEqual(self.opener.urls[0], _ENDPOINT)


if __name__ == "__main__":
    unittest.main()
