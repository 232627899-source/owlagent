# -*- coding: utf-8 -*-
"""试运行与真调同一把尺（2026-09-26·自检 F-24 收尾）。

原先有几道「本机就会当场拒掉」的闸只写在真调里（服务商收不了参考图 / 改不了图 / 音乐语音接口没接通、
视频参考素材约束 / 智能时长 / 自动配音、批量出图已达标、要念的只剩排版记号），试运行却说「参数和能力都核过了」——
真调随即被拒，等于给了假放心。这里钉死：
  ① 这些情形试运行一律报「真调会被当场拒掉」，原因与真调抛出的是同一句（同一处判断）；
  ② 灵刻视频接口接不住的参考素材 / 配音开关：照做，但试运行与真调回执都写明「这次只按什么生成」，绝不悄悄丢；
  ③ 3D 要的格式出不了按 glb 出：试运行与真调回执写明；
  ④ 最近一次巡检密钥被拒：试运行不再说「核过了、去掉 dry_run 就是真做」；
  ⑤ 服务商接得住的情形逐字节不受影响（不多拦一个）。
"""
import time
import unittest
from unittest import mock

from owlagent_engine import tools as T  # 先进 tools（避免先导子模块的循环导入）
from owlagent_engine import mediatools as M
from owlagent_engine import image, music, tts, video, threed

MINIMAX = "https://api.minimaxi.com/v1"
LINGKE = "https://api.lk888.ai/v1"
VOLC = "https://ark.cn-beijing.volces.com/api/v3"
OTHER = "https://api.example.com/v1"
PNG = {"b64": "iVBORw0KGgo=", "mime": "image/png"}


class _Cfg(unittest.TestCase):
    ATTRS = ("_IMAGE_GEN", "_VIDEO_GEN", "_THREED_GEN", "_MUSIC_GEN", "_SPEECH_GEN", "_VIDEO_SOURCE", "_VIDEO_SOURCES", "_CONV_IMAGES")

    def setUp(self):
        self._saved = {a: getattr(T, a) for a in self.ATTRS}
        T._VIDEO_SOURCE = None
        T._VIDEO_SOURCES = []
        T._CONV_IMAGES = []

    def tearDown(self):
        for a, v in self._saved.items():
            setattr(T, a, v)

    def dry(self, name, args):
        return M.paid_dry_run(name, dict(args, dry_run=True))


class ImageParityTest(_Cfg):
    def test_1_海螺改图_试运行说真调会拒_与真调同一句(self):
        T._IMAGE_GEN = {"type": "openai-compatible", "baseURL": MINIMAX, "model": "image-01"}
        with mock.patch.object(M, "_resolve_edit_source", return_value=PNG):
            out = self.dry("edit_image", {"prompt": "把背景换成海边"})
        self.assertIn("按现在的配置真调会被当场拒掉", out)
        self.assertIn("暂不支持按标注改这张图", image.edit_refusal(MINIMAX))
        self.assertIn(image.edit_refusal(MINIMAX), out)
        self.assertNotIn("参数和能力都核过了", out)
        with self.assertRaises(RuntimeError) as cm:
            image.edit_image(MINIMAX, "k", "image-01", "改", "AAAA")
        self.assertEqual(str(cm.exception), image.edit_refusal(MINIMAX), "真调抛的就是同一句")

    def test_2_海螺带参考图_试运行说真调会拒(self):
        T._IMAGE_GEN = {"type": "openai-compatible", "baseURL": MINIMAX, "model": "image-01"}
        with mock.patch.object(M, "_resolve_reference_images", return_value=(["data:image/png;base64,AAAA"], [1], [], False)):
            out = self.dry("make_image", {"prompt": "产品海报", "reference_images": [1]})
        self.assertIn("暂不支持带参考图", image.refs_refusal(MINIMAX))
        self.assertIn(image.refs_refusal(MINIMAX), out)
        self.assertNotIn("参数和能力都核过了", out)
        with self.assertRaises(RuntimeError) as cm:
            image.generate_image(MINIMAX, "k", "image-01", "猫", reference_images=["data:image/png;base64,AAAA"])
        self.assertEqual(str(cm.exception), image.refs_refusal(MINIMAX))

    def test_3_接得住的服务商不多拦(self):
        T._IMAGE_GEN = {"type": "openai-compatible", "baseURL": OTHER, "model": "gpt-image-1"}
        with mock.patch.object(M, "_resolve_edit_source", return_value=PNG):
            out = self.dry("edit_image", {"prompt": "把背景换成海边"})
        self.assertIn("参数和能力都核过了", out)
        self.assertEqual(image.edit_refusal(OTHER), "")
        self.assertEqual(image.refs_refusal(OTHER), "")

    def test_4_批量已达标_试运行说真调会先拦下(self):
        T._IMAGE_GEN = {"type": "openai-compatible", "baseURL": OTHER, "model": "gpt-image-1"}
        from owlagent_engine import brandstyle
        with mock.patch.object(brandstyle, "batch_target", return_value=3), mock.patch.object(brandstyle, "batch_made", return_value=3):
            out = self.dry("make_image", {"prompt": "第四张"})
            self.assertIn("本批目标张数已经出完", out)
            self.assertIn("本批目标 3 张已经全部出完", M.tool_make_image({"prompt": "第四张"}), "真调同一处判断")
            self.assertNotIn("本批目标张数已经出完", self.dry("make_image", {"prompt": "第三张重画", "replace_index": 3}), "重画放行")


class MusicSpeechParityTest(_Cfg):
    def test_5_音乐接口没接通(self):
        T._MUSIC_GEN = {"type": "openai-compatible", "baseURL": OTHER, "model": "m"}
        out = self.dry("make_music", {"prompt": "轻快"})
        self.assertIn("音乐接口还没接入", music.provider_refusal(OTHER))
        self.assertIn(music.provider_refusal(OTHER), out)
        self.assertNotIn("参数和能力都核过了", out)
        with self.assertRaises(RuntimeError) as cm:
            music.generate_music(OTHER, "k", "m", "轻快")
        self.assertEqual(str(cm.exception), music.provider_refusal(OTHER))
        for ok_url in (MINIMAX, LINGKE):
            self.assertEqual(music.provider_refusal(ok_url), "")

    def test_6_海螺歌词长度提醒_不拦(self):
        T._MUSIC_GEN = {"type": "openai-compatible", "baseURL": MINIMAX, "model": "music-1.5"}
        out = self.dry("make_music", {"prompt": "流行", "lyrics": "短"})
        self.assertIn("MiniMax 单曲歌词一般要 10～3000 字", out)
        self.assertIn("参数和能力都核过了", out, "只是提醒，不当拦")
        self.assertNotIn("10～3000", self.dry("make_music", {"prompt": "流行", "lyrics": "这是一首十个字以上的歌词呀"}))

    def test_7_语音接口没接通_和只剩排版记号(self):
        T._SPEECH_GEN = {"type": "openai-compatible", "baseURL": OTHER, "model": "tts-1"}
        out = self.dry("make_speech", {"text": "你好"})
        self.assertIn("语音接口还没接入", tts.provider_refusal(OTHER))
        self.assertIn(tts.provider_refusal(OTHER), out)
        self.assertNotIn("参数和能力都核过了", out)
        with self.assertRaises(RuntimeError) as cm:
            tts.generate_speech(OTHER, "k", "tts-1", "你好")
        self.assertEqual(str(cm.exception), tts.provider_refusal(OTHER))
        for ok_url in (MINIMAX, LINGKE, VOLC):
            self.assertEqual(tts.provider_refusal(ok_url), "")
        T._SPEECH_GEN = {"type": "openai-compatible", "baseURL": MINIMAX, "model": "speech-2.6-hd"}
        md = self.dry("make_speech", {"text": "```\n```"})
        self.assertEqual(tts.clean_for_speech("```\n```"), "", "夹具前提：清理后确实为空")
        self.assertIn("清理后没有可朗读的文字", md)


class VideoParityTest(_Cfg):
    def test_8_火山不支持智能时长和自动配音_试运行都列出_真调抛第一条(self):
        T._VIDEO_GEN = {"type": "openai-compatible", "baseURL": VOLC, "model": "doubao-seedance-1-0-lite-t2v"}
        out = self.dry("make_video", {"prompt": "海边日落延时", "seconds": -1, "generate_audio": True})
        self.assertIn("不支持「智能时长」", out)
        self.assertIn("不支持自动配音", out)
        refusals, _ = video.input_issues(VOLC, "doubao-seedance-1-0-lite-t2v", seconds=-1, generate_audio=True)
        with mock.patch.object(video, "_req", side_effect=AssertionError("不该发请求")):
            with self.assertRaises(RuntimeError) as cm:
                video.generate_video(VOLC, "k", "doubao-seedance-1-0-lite-t2v", "海边", seconds=-1, generate_audio=True)
        self.assertEqual(str(cm.exception), refusals[0], "真调抛的就是试运行列的第一条")

    def test_9_参考图超过九张(self):
        T._VIDEO_GEN = {"type": "openai-compatible", "baseURL": VOLC, "model": "doubao-seedance-2-5"}
        refusals, notes = video.input_issues(VOLC, "doubao-seedance-2-5", n_images=10)
        self.assertEqual(len(refusals), 1)
        self.assertIn("参考图最多 9 张", refusals[0])
        self.assertEqual(notes, [])
        self.assertEqual(video.input_issues(VOLC, "doubao-seedance-2-5", n_images=3), ([], []), "合规照放")

    def test_10_灵刻接不住参考素材_照做但写明(self):
        T._VIDEO_GEN = {"type": "openai-compatible", "baseURL": LINGKE, "model": "kling-v3"}
        T._VIDEO_SOURCES = [PNG, PNG]
        out = self.dry("make_video", {"prompt": "产品旋转展示", "reference_last_images": 2})
        self.assertIn("真调时：这家服务商（灵刻）的视频接口还没接参考图", out)
        self.assertIn("参数和能力都核过了", out, "照做、不拦")
        with mock.patch.object(video, "generate_video", return_value={"b64": "AAAA", "mime": "video/mp4"}), \
                mock.patch.object(M, "_auto_save_assets_to_project", return_value=[]):
            res = M.tool_make_video({"prompt": "产品旋转展示", "reference_last_images": 2})
        self.assertTrue(res["text"].startswith("（这家服务商（灵刻）的视频接口还没接参考图——这次只按文字描述生成。）"), res["text"][:80])
        self.assertEqual(video.input_issues(LINGKE, "kling-v3"), ([], []), "没带素材就一个字不加")


class ThreeDAndKeyTest(_Cfg):
    def test_11_3D格式出不了按glb出_都写明(self):
        self.assertEqual(threed.format_note("glb"), "")
        self.assertEqual(threed.format_note(""), "")
        self.assertEqual(threed.format_note("obj"), "")
        note = threed.format_note("blend")
        self.assertIn("「blend」格式这里出不了，按 glb 出", note)
        T._THREED_GEN = {"type": "openai-compatible", "baseURL": VOLC, "model": "hyper3d-gen2", "asyncDeliver": True}
        self.assertIn("真调时：" + note, self.dry("make_3d", {"prompt": "木椅", "fileformat": "blend"}))
        with mock.patch.object(threed, "create_3d_task", return_value={"taskId": "t1", "model": "hyper3d-gen2", "format": "glb"}):
            res = M.tool_make_3d({"prompt": "木椅", "fileformat": "blend"})
        self.assertTrue(res["text"].startswith("（" + note + "。）\n"), res["text"][:80])

    def test_12_巡检密钥被拒_不说核过了去掉就是真做(self):
        now = time.time() * 1000
        T._IMAGE_GEN = {"type": "openai-compatible", "baseURL": OTHER, "model": "gpt-image-1",
                        "keyCheck": {"ok": False, "keyInvalid": True, "at": now - 60000}}
        out = self.dry("make_image", {"prompt": "猫"})
        self.assertNotIn("去掉 dry_run 再调一次就是真做", out)
        self.assertIn("模型列表访问权限", out)
        self.assertIn("实际调用能否成功还要单独确认", out)
        self.assertIn("真调可能产生费用", out)
        self.assertNotIn("真调多半会失败", out)
        self.assertNotIn("核对或换密钥", out)
        T._IMAGE_GEN["keyCheck"] = {"ok": True, "keyInvalid": False, "at": now - 60000}
        self.assertIn("去掉 dry_run 再调一次就是真做", self.dry("make_image", {"prompt": "猫"}), "巡检通的照旧")


if __name__ == "__main__":
    unittest.main()
