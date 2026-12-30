# -*- coding: utf-8 -*-
"""门禁：纯文本模型(如 DeepSeek)绝不收到图片块——describe_images_for_textonly 的「清图兜底」铁律。

用户 2026-06-20：Word/PPT 内嵌图现在也会被 enrich 挂进消息 images。纯文本模型(确定不识图)这条必须守住：
**绝不把图片块发给它**——轻则被忽略、重则整轮 400 报错。
用户 2026-06-26：本地视觉模型(Qwen-VL)已从系统移除——识图统一用在「模型设置」里配置的对话/识图模型
（在线视觉模型，或本地 Ollama 视觉模型）。所以这里**不再调用任何本地 VL 把图转文字**，对纯文本模型只做
「清图 + 如实留字、绝不静默丢」这一件事。本门禁把它钉成常驻断言：谁日后又让纯文本模型的图块漏出去，当场红灯。
"""
import unittest

from owlagent_engine import imagedesc


def _provs(model):
    return [{"type": "openai", "model": model}]


class TestTextonlyImageGuard(unittest.TestCase):
    def test_vision_model_untouched(self):
        """视觉模型：原样不动——图片照留、正文不改（本模块不插手、绝不降级）。"""
        msgs = [{"role": "user", "content": "看图", "images": ["data:image/png;base64,AAAA"]}]
        imagedesc.describe_images_for_textonly(_provs("gpt-5.1"), msgs)
        self.assertEqual(msgs[0]["images"], ["data:image/png;base64,AAAA"])
        self.assertEqual(msgs[0]["content"], "看图")

    def test_textonly_clears_images_and_notes(self):
        """核心铁律：纯文本模型 + 有图 → 图块必须清掉、且如实留一行告知有图看不了（含换模型 / 配 Ollama 两条路）。"""
        msgs = [
            {
                "role": "user",
                "content": "翻译这份带图的 Word",
                "images": ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"],
            }
        ]
        imagedesc.describe_images_for_textonly(_provs("deepseek-chat"), msgs)
        self.assertEqual(msgs[0]["images"], [])  # 绝不把图块发给纯文本模型（防 400）
        self.assertIn("2 张图片", msgs[0]["content"])  # 如实告知张数
        self.assertIn("无法读取图片内容", msgs[0]["content"])
        self.assertIn("Ollama", msgs[0]["content"])  # 给出「配置本地 Ollama 识图模型」这条路
        self.assertIn("翻译这份带图的 Word", msgs[0]["content"])  # 原正文保留、绝不覆盖

    def test_textonly_no_images_is_noop(self):
        msgs = [{"role": "user", "content": "纯文字提问"}]
        imagedesc.describe_images_for_textonly(_provs("deepseek-reasoner"), msgs)
        self.assertEqual(msgs[0]["content"], "纯文字提问")
        self.assertIsNone(msgs[0].get("images"))

    def test_force_clears_even_for_vision_model(self):
        """force=True（识图拒收反应式兜底）：连"被认定支持识图"的模型也强制清图、留诚实说明。"""
        msgs = [{"role": "user", "content": "看这张图", "images": ["data:image/png;base64,AAAA"]}]
        imagedesc.describe_images_for_textonly(_provs("gpt-5.5"), msgs, force=True)
        self.assertEqual(msgs[0]["images"], [])
        self.assertIn("无法读取图片内容", msgs[0]["content"])
        self.assertIn("看这张图", msgs[0]["content"])  # 原正文保留

    def test_assistant_message_untouched(self):
        """助手历史轮：不动（清图只针对用户消息）。"""
        msgs = [{"role": "assistant", "content": "历史回复", "images": ["data:image/png;base64,AAAA"]}]
        imagedesc.describe_images_for_textonly(_provs("deepseek-chat"), msgs)
        self.assertEqual(msgs[0]["images"], ["data:image/png;base64,AAAA"])

    def test_no_local_vl_attribute_left(self):
        """回潮防线：本地 Qwen-VL 已彻底移除——imagedesc 不得再留任何本地 VL 客户端符号
        （_vl_up / _describe / local_vision_available / ocr_grounding_via_local / _VL_URL）。"""
        for name in ("_vl_up", "_describe", "_img_to_temp", "local_vision_available",
                     "ocr_grounding_via_local", "_VL_URL"):
            self.assertFalse(hasattr(imagedesc, name), f"imagedesc 仍残留已删的本地 VL 符号：{name}")


class TestTextOnlyList(unittest.TestCase):
    """纯文本清单（一处真源）：家族前缀 + 视觉例外——新型号自动覆盖，识图款绝不误伤。"""

    def test_v4_flash_is_text_only(self):
        self.assertTrue(imagedesc.model_lacks_vision("deepseek-v4-flash"))

    def test_future_deepseek_text_models_covered(self):
        for m in ("deepseek-chat", "deepseek-reasoner", "deepseek-r1", "deepseek-v5-turbo", "DeepSeek_V6"):
            self.assertTrue(imagedesc.model_lacks_vision(m), m)

    def test_vision_variants_never_downgraded(self):
        """铁律 0 钉子：能看图的 deepseek 视觉款绝不被误判成纯文本（误判＝把识图能力砍掉）。"""
        for m in ("deepseek-vl2", "deepseek-vl-7b", "deepseek-v4-vision", "deepseek-ocr", "deepseek-omni"):
            self.assertFalse(imagedesc.model_lacks_vision(m), m)

    def test_unknown_models_still_vision(self):
        """保守白名单不变：拿不准一律当它能识图、照常直发图。"""
        for m in ("glm-5.3", "gpt-5.5", "qwen-max", "claude-sonnet-4", "", None):
            self.assertFalse(imagedesc.model_lacks_vision(m), m)


class TestConvertToTextBeforeSend(unittest.TestCase):
    """T123-b：模型不认图时，**发出去之前**先把图转成文字描述并入正文——绝不静默丢图、也绝不发图块（防 400）。"""

    def setUp(self):
        from owlagent_engine import agent

        agent._IMG_REJECT_MEMO.clear()

    def _msgs(self, n=4):
        return [{"role": "user", "content": "看看这几张图",
                 "images": ["data:image/png;base64,AAA%d" % i for i in range(n)]}]

    def test_converts_when_chain_has_vision_model(self):
        """链里有识图模型 → 逐张转成文字并入正文；图块仍然清空（一次真实 HTTP 都不发给纯文本模型）。"""
        from unittest import mock

        from owlagent_engine import visiondesc

        msgs = self._msgs(4)
        provs = [{"type": "openai", "model": "deepseek-v4-flash", "baseURL": "http://x"},
                 {"type": "openai", "model": "gpt-5.1", "baseURL": "http://y"}]
        calls = []

        def _fake(chain, sysp, userp, urls, status_cb=None, timeout=180):
            calls.append(chain[0].get("model"))
            return "图里写着：季度营收 1,234 万元。"

        from owlagent_engine import digest
        with mock.patch.object(digest, "_vision_describe", _fake):
            m = imagedesc.describe_images_for_textonly(provs, msgs)
        self.assertEqual(m, 4)
        self.assertEqual(msgs[0]["images"], [])                      # 图块绝不发给纯文本模型
        self.assertIn("【图1】", msgs[0]["content"])
        self.assertIn("【图4】", msgs[0]["content"])
        self.assertIn("季度营收 1,234 万元", msgs[0]["content"])
        self.assertIn("「gpt-5.1」", msgs[0]["content"])              # 明着说借了谁，绝不偷偷换家
        self.assertIn("看看这几张图", msgs[0]["content"])              # 原正文保留
        self.assertEqual(calls, ["gpt-5.1"] * 4)                      # 逐张交给链里那条识图模型
        # 判定真源仍只有一处：识图链里绝不含被判定为纯文本的那条
        self.assertEqual([p["model"] for p in visiondesc.pick_vision_providers(provs)], ["gpt-5.1"])

    def test_no_vision_in_chain_keeps_honest_note(self):
        """链里一条识图模型都没有 → 与转描述上线前**逐字一致**的诚实说明（绝不静默丢图、绝不编造）。"""
        msgs = self._msgs(2)
        provs = [{"type": "openai", "model": "deepseek-chat", "baseURL": "http://x"}]
        m = imagedesc.describe_images_for_textonly(provs, msgs)
        self.assertEqual(m, 0)
        self.assertEqual(msgs[0]["images"], [])
        self.assertIn("无法读取图片内容", msgs[0]["content"])
        self.assertIn("Ollama", msgs[0]["content"])
        self.assertNotIn("【图1】", msgs[0]["content"])

    def test_convert_failure_falls_back_to_note(self):
        """转描述整个抛异常 → 退回诚实说明，绝不比现状差、绝不把图块漏出去。"""
        from unittest import mock

        from owlagent_engine import visiondesc

        msgs = self._msgs(2)
        provs = [{"type": "openai", "model": "deepseek-v4-flash", "baseURL": "http://x"},
                 {"type": "openai", "model": "gpt-5.1", "baseURL": "http://y"}]
        with mock.patch.object(visiondesc, "images_to_text", side_effect=RuntimeError("boom")):
            m = imagedesc.describe_images_for_textonly(provs, msgs)
        self.assertEqual(m, 0)
        self.assertEqual(msgs[0]["images"], [])
        self.assertIn("无法读取图片内容", msgs[0]["content"])

    def test_partial_failure_reported_honestly(self):
        """一张识别不出来 → 那一位如实写「没能识别出内容」，绝不编造，也不连累其余张。"""
        from unittest import mock

        from owlagent_engine import visiondesc

        msgs = self._msgs(3)
        provs = [{"type": "openai", "model": "deepseek-v4-flash", "baseURL": "http://x"},
                 {"type": "openai", "model": "gpt-5.1", "baseURL": "http://y"}]
        with mock.patch.object(visiondesc, "images_to_text", return_value=["甲图内容", None, "丙图内容"]):
            m = imagedesc.describe_images_for_textonly(provs, msgs)
        self.assertEqual(m, 2)
        self.assertIn("【图2】（这张没能识别出内容）", msgs[0]["content"])

    def test_memo_is_per_provider_not_whole_chain(self):
        """铁律 0 钉子：备用链里某条脏线路被记了识图拒收，**绝不能**因此砍掉主模型的识图能力。"""
        from owlagent_engine import agent

        main = {"type": "openai", "model": "gpt-5.1", "baseURL": "http://main"}
        dirty = {"type": "openai", "model": "gpt-5.1", "baseURL": "http://dirty"}
        agent._note_vision_reject(dirty)
        msgs = self._msgs(1)
        self.assertEqual(imagedesc.describe_images_for_textonly([main, dirty], msgs), 0)
        self.assertEqual(len(msgs[0]["images"]), 1)  # 主模型照常直发图，一点没动
        # 反过来：主 provider 自己被记了 → 发前就当它不识图（省掉每轮一次必败的往返）
        agent._note_vision_reject(main)
        msgs2 = self._msgs(1)
        imagedesc.describe_images_for_textonly([main, dirty], msgs2)
        self.assertEqual(msgs2[0]["images"], [])

    def test_rejected_line_never_reused_for_describing(self):
        """被实证识图拒收的那条线路，绝不再拿去转描述（否则又是一次必败的 400）。"""
        from owlagent_engine import agent, visiondesc

        bad = {"type": "openai", "model": "gpt-5.1", "baseURL": "http://bad"}
        good = {"type": "openai", "model": "gpt-5.2", "baseURL": "http://good"}
        agent._note_vision_reject(bad)
        self.assertEqual([p["model"] for p in visiondesc.pick_vision_providers([bad, good])], ["gpt-5.2"])

    def test_status_cb_reaches_vision_call(self):
        """限流值守的实况（digest 的 status_cb）要能透到对话事件流上，别让用户干等黑屏。"""
        from unittest import mock

        from owlagent_engine import digest

        seen = []
        msgs = self._msgs(1)
        provs = [{"type": "openai", "model": "deepseek-v4-flash", "baseURL": "http://x"},
                 {"type": "openai", "model": "gpt-5.1", "baseURL": "http://y"}]

        def _fake(chain, sysp, userp, urls, status_cb=None, timeout=180):
            if status_cb:
                status_cb("正在等配额、自动重试…")
            return "图里是一张流程图。"

        with mock.patch.object(digest, "_vision_describe", _fake):
            imagedesc.describe_images_for_textonly(provs, msgs, status_cb=seen.append)
        self.assertIn("正在等配额、自动重试…", seen)


if __name__ == "__main__":
    unittest.main()
