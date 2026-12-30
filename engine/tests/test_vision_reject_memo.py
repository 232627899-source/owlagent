# -*- coding: utf-8 -*-
"""能力协商结果缓存行为测试（首响加速⑧·2026-08-24）：
识图拒收被实证一次后记账；下轮同线路发前直接剥离（不再白撞失败往返）；换线路/换模型互不影响；拒收处真记账。
2026-09-30 F-06 补：digest 看图分发撞到 400 拒收同样当场记账（含 visioncheck 落盘口径），
后续挑线路 / 看图分发直接跳过——对话模型看不了图时，每张图不再先白撞一跳。"""
import os
import tempfile
import unittest
import urllib.error
from contextlib import ExitStack
from unittest.mock import patch

from owlagent_engine import agent, visioncheck, visiondesc


class _IsolatedVisionCache(unittest.TestCase):
    def setUp(self):
        # forget() 只清内存。每个用例也要隔离落盘记录，避免上一轮的拒收结果影响首次请求。
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = stack.enter_context(tempfile.TemporaryDirectory())
        stack.enter_context(patch.dict(os.environ, {"OWLAGENT_DATA_ROOTS": root}))
        stack.enter_context(patch.dict(agent._IMG_REJECT_MEMO, clear=True))
        stack.enter_context(patch.dict(visioncheck._MEM, clear=True))


class TestVisionRejectMemo(_IsolatedVisionCache):
    def test_note_and_known_roundtrip(self):
        p = {"baseURL": "https://relay.example/v1/", "model": "gpt-5.x"}
        self.assertFalse(agent._known_vision_reject(p), "未记账前不得误判")
        agent._note_vision_reject(p)
        self.assertTrue(agent._known_vision_reject(p), "记账后必须命中")
        # 尾斜杠差异同一线路（键已归一）
        self.assertTrue(agent._known_vision_reject({"baseURL": "https://relay.example/v1", "model": "gpt-5.x"}), "尾斜杠归一后同线路")
        # 换线路/换模型互不影响（缓存按线路+模型版本失效）
        self.assertFalse(agent._known_vision_reject({"baseURL": "https://relay.example/v1", "model": "gpt-6"}), "换模型版本自然失效")
        self.assertFalse(agent._known_vision_reject({"baseURL": "https://other.example/v1", "model": "gpt-5.x"}), "换线路互不影响")

    def test_reject_site_notes_memo(self):
        """实跑三轮发送，记录每次真正进入模型调用时是否还带图。"""
        calls = []

        def send(provider, system_text, user_messages, **kwargs):
            has_image = bool(user_messages[0].get("images"))
            calls.append(has_image)
            if provider == P_TEXT and has_image:
                raise _reject_exc(REJECT_BODY)
            yield {"type": "text", "text": "ok"}

        def run(provider):
            calls.clear()
            messages = [{"role": "user", "content": "请查看图片", "images": ["data:image/png;base64,AA=="]}]
            events = list(agent.run_agent([provider], messages))
            self.assertEqual(events[-1]["type"], "done")

        with patch.object(agent, "_run_one", send), patch.object(agent, "_vc_blind", return_value=False) as probe, \
                patch.object(visiondesc, "images_to_text", return_value=None):
            run(P_TEXT)
            self.assertEqual(calls, [True, False], "首次拒绝后只重试一次纯文本")
            self.assertTrue(agent._known_vision_reject(P_TEXT), "拒收后必须记住这条线路")
            probe.reset_mock()
            run(P_TEXT)
            self.assertEqual(calls, [False], "同线路下一轮发前直接剥离，避免重复失败")
            probe.assert_not_called()
            run({**P_TEXT, "model": "new-model"})
            self.assertEqual(calls, [True], "换模型后必须重新允许直接发图")


def _reject_exc(body):
    e = urllib.error.HTTPError(url="http://x/v1/chat/completions", code=400,
                               msg="Bad Request", hdrs=None, fp=None)
    e._body_text = body
    return e


P_TEXT = {"baseURL": "http://head/v1", "model": "glm-5.3", "apiKey": "k1", "type": "openai"}
P_VISION = {"baseURL": "http://bak/v1", "model": "MiniMax-M3", "apiKey": "k2", "type": "openai"}
REJECT_BODY = "{\"error\":{\"message\":\"messages.content.type 参数非法，取值范围 ['text']\"}}"


class TestDigestRejectAutoMemo(_IsolatedVisionCache):
    """F-06：digest 看图分发撞 400 拒收 → 当场记账 → 后续直接跳过。"""

    def test_400_reject_recorded_both_places(self):
        from owlagent_engine import digest
        with _reject_exc(REJECT_BODY) as error:
            self.assertTrue(digest._note_vision_reject_once(error, P_TEXT))
        self.assertTrue(agent._known_vision_reject(P_TEXT), "能力协商要记上")
        visioncheck.forget(P_TEXT)
        self.assertEqual(visioncheck.cached(P_TEXT), "blind", "清空内存后应能从磁盘恢复拒收记录")

    def test_net_error_not_recorded(self):
        from owlagent_engine import digest
        self.assertFalse(digest._note_vision_reject_once(urllib.error.URLError("reset"), P_TEXT))
        self.assertFalse(agent._known_vision_reject(P_TEXT))

    def test_400_other_body_not_recorded(self):
        from owlagent_engine import digest
        with _reject_exc('{"error":{"message":"invalid model"}}') as error:
            self.assertFalse(digest._note_vision_reject_once(error, P_TEXT))
        self.assertFalse(agent._known_vision_reject(P_TEXT))

    def test_recorded_provider_skipped_in_chain(self):
        from owlagent_engine import digest
        with _reject_exc(REJECT_BODY) as error:
            digest._note_vision_reject_once(error, P_TEXT)
        picked = visiondesc.pick_vision_providers([P_TEXT, P_VISION])
        self.assertEqual([p["model"] for p in picked], ["MiniMax-M3"], "记账后这条线路直接跳过")
        ordered = digest._vision_order([P_TEXT, P_VISION])
        self.assertEqual(ordered[0]["model"], "MiniMax-M3", "看图分发把能看的排前")
        self.assertIn("glm-5.3", [p["model"] for p in ordered], "线路一条不少（垫后），不砍能力")

    def test_swap_reason_now_specific(self):
        from owlagent_engine import digest
        with _reject_exc(REJECT_BODY) as error:
            digest._note_vision_reject_once(error, P_TEXT)
        why = visiondesc.skip_reason(P_TEXT)
        self.assertIn("不收图片", why, "回执原因从「这次没成功」变成「之前试过、不收图片」")

    def test_describe_wiring_records_reject(self):
        """真跑一遍分发：主模型 400 拒收 → 当场记账；再跑一遍 → 主模型直接跳过（不白撞）。"""
        from owlagent_engine import digest

        calls = []

        def _fake_vc(provider, system, user, imgs, timeout=180):
            calls.append(provider["model"])
            if provider["model"] == "glm-5.3":
                raise _reject_exc(REJECT_BODY)
            return "一张测试图的描述"

        with patch.object(digest, "_vision_complete", _fake_vc):
            out1 = digest._vision_describe([P_TEXT, P_VISION], "s", "u", ["data:image/png;base64,x"])
            self.assertTrue(out1 and "测试图" in out1)
            self.assertEqual(calls, ["glm-5.3", "MiniMax-M3"], "第一遍：拒收后落到备用")
            self.assertTrue(agent._known_vision_reject(P_TEXT), "当场记账")
            calls.clear()
            out2 = digest._vision_describe([P_TEXT, P_VISION], "s", "u", ["data:image/png;base64,x"])
            self.assertTrue(out2 and "测试图" in out2)
            self.assertEqual(calls, ["MiniMax-M3"], "第二遍：记账后直接用能看的，不再白撞")


if __name__ == "__main__":
    unittest.main()
