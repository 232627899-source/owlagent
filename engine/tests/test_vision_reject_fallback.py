# -*- coding: utf-8 -*-
"""门禁：模型/中转通道「**收到图片就拒收**」(识图拒收 400) 时的**自动转文字重试**契约。

用户真机困惑："为什么 gpt5.5 模型老是用不了，明明有很多额度？"——
根因：**用不了≠没额度**。会话里一旦夹了图片（生成过 LOGO、画布改图拍平的标注图…），每一轮都会把这些图片
再发给模型；而用户配的这条 openai 兼容**中转通道**只认纯文本 content，收到 `image_url` 就直接
400「unknown variant `image_url`, expected `text`」（Rust serde）。于是"明明有额度、却老是用不了"——
跟额度毫无关系，是**这条通道不收图**。注意：gpt-5.5 模型本身支持识图、是这条中转不收，故无法靠
imagedesc 的保守白名单**预判**（那会误伤真识图的模型），只能**被拒之后回过头来**把图转文字、再重试。本门禁钉死：

  ① 识图拒收(400 unknown variant image_url / 不支持图片) → 把图就地转文字（本地识图起着就转描述、
     没起就留诚实说明）→ **原样重试一次**，让对话继续（用户至少能正常用文字、历史图不再噎住它）；
  ② 重试前**确实把图清掉**（否则重试又被同样拒收）、并给用户一条诚实状态「看不了图、改发文字」；
  ③ 已经吐过字 / 没有可剥离的图 / 剥过仍被拒 → **如实告知**（点明「不是额度问题」、绝不把 Rust 报文甩给用户）；
  ④ **不是识图拒收的普通 400**（如上下文超长 / 模型名错）→ 绝不误判、绝不剥图，走原有通用报错；
  ⑤ force=True 是这条反应式兜底**专用**：跳过保守白名单、强制转文字——但默认(force=False)对视觉模型**纹丝不动**
     （绝不误伤真识图的模型，这是用户定的红线）。

全程离线：把 `_run_one` 换成按"剧本"抛 HTTPError / 产事件的桩；本地视觉模型(Qwen-VL)已移除，
故识图拒收后只把图块清掉、留诚实说明（不再有任何本地 VL 转文字）；system prompt 也桩成定值，单测零外部依赖。
"""
import io
import unittest
import urllib.error

from owlagent_engine import agent as A
from owlagent_engine import imagedesc


# 真机那条报文（messages[11] 第 267 万列＝那张大图被拒）——逐字当样本钉死分类器。
_SERDE = (
    '{"error":{"message":"Failed to deserialize the JSON body into the target type: '
    "messages[11]: unknown variant `image_url`, expected `text` at line 1 column 2673799"
    '","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}'
)
_IMG = "data:image/png;base64," + "A" * 64


def _http400(body_str):
    return urllib.error.HTTPError(
        "http://x/v1/chat/completions", 400, "Bad Request", {}, io.BytesIO(body_str.encode("utf-8"))
    )


def _prov(model="gpt-5.5", base="http://x/v1"):
    return {"type": "openai", "model": model, "baseURL": base, "apiKey": "K"}


def _umsgs_with_img(text="红圈的叶子和枝桠删除"):
    return [{"role": "user", "content": text, "images": [_IMG]}]


class _FakeRunOne:
    """按"剧本"替 _run_one。每次被 run_agent 调用即记一笔（调用时机＝那一刻 user_messages 是否还带图，
    用来证明"重试前确实把图清掉了"）。剧本每项＝(kind, payload)：
      · ("raise", exc)              → 这次一开流就抛 exc（识图拒收的 400 正发生在开连接阶段、未吐字）；
      · ("yield", [events])         → 这次依次产出这些事件后正常收尾；
      · ("yield_raise",([events],exc)) → 先产出事件（已吐字）再抛 exc（测"已输出过正文就不能重发"）。
    剧本用尽后复用最后一项。"""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0
        self.images_at_call = []  # 每次被调用时 user_messages 是否还带图

    def __call__(self, provider, system_text, user_messages, **kw):
        # **kw 收下 system_parts 之类的新增可选参数（C16 加的）：这组用例验的是识图拒收后的
        # 剥图重试，不该因为被测函数多带一个可选参数就整组不被调用。
        self.calls += 1
        self.images_at_call.append(
            any((m.get("role") or "user") == "user" and m.get("images") for m in (user_messages or []))
        )
        idx = min(self.calls - 1, len(self.outcomes) - 1)
        return self._gen(*self.outcomes[idx])

    def _gen(self, kind, payload):
        if kind == "raise":
            raise payload
        if kind == "yield_raise":
            events, exc = payload
            for ev in events:
                yield ev
            raise exc
        for ev in payload:  # "yield"
            yield ev


class _RunAgentBase(unittest.TestCase):
    def setUp(self):
        self._orig_run_one = A._run_one
        self._orig_sys = A.build_system_prompt
        A.build_system_prompt = lambda **k: "SYS"  # 系统提示桩成定值，免去真实拼装
        A._IMG_REJECT_MEMO.clear()  # 2026-08-24 能力协商缓存（首响加速⑧）跨轮持久——每个用例自清，保用例间独立

    def tearDown(self):
        A._run_one = self._orig_run_one
        A._IMG_REJECT_MEMO.clear()
        A.build_system_prompt = self._orig_sys

    def _install(self, outcomes):
        self.fake = _FakeRunOne(outcomes)
        A._run_one = self.fake


class TestClassifier(unittest.TestCase):
    def test_serde_image_url_is_vision_reject(self):
        """真机那条 unknown variant `image_url` → 判为识图拒收。"""
        self.assertTrue(A._is_vision_reject(_SERDE))

    def test_glm_content_type_reject_is_vision_reject(self):
        """GLM/智谱系端点的同款拒收（2026-08-31 用户企微真机）：
        「messages.content.type 参数非法，取值范围 ['text']」→ 判为识图拒收（端点只收纯文本、会话夹图被噎）。"""
        body = '{"error":{"code":"400","message":"messages.content.type 参数非法，取值范围 [\'text\']"}}'
        self.assertTrue(A._is_vision_reject(body))
        # 只含 content.type 字样但非「取值范围 ['text']」的其它 400 不误判
        self.assertFalse(A._is_vision_reject('{"error":{"message":"messages.content.type 参数非法，取值范围 [\'text\',\'image_url\']"}}'))

    def test_plain_phrases_are_vision_reject(self):
        """各家「不支持图片/视觉」的直白措辞 → 同样判识图拒收。"""
        for b in (
            "This model does not support image input.",
            "Vision is not supported by this endpoint",
            "image_url is not allowed here",
            "no vision support on this relay",
            "multimodal is not enabled for this model",
        ):
            self.assertTrue(A._is_vision_reject(b), b)

    def test_unrelated_400_not_vision_reject(self):
        """普通 400（上下文超长 / 模型名错 / 额度 / 限流）→ 绝不误判成识图拒收。"""
        for b in (
            '{"error":{"message":"context length exceeded"}}',
            '{"error":{"message":"model not found"}}',
            "You are out of quota. insufficient_quota",
            "rate limit reached, try again later",
            "invalid api key",
        ):
            self.assertFalse(A._is_vision_reject(b), b)

    def test_messages_have_images(self):
        self.assertTrue(A._messages_have_images([{"role": "user", "images": ["x"]}]))
        self.assertFalse(A._messages_have_images([{"role": "user", "content": "hi"}]))
        self.assertFalse(A._messages_have_images([{"role": "assistant", "images": ["x"]}]))  # 只认 user
        self.assertFalse(A._messages_have_images([]))
        self.assertFalse(A._messages_have_images(None))


class TestForceStrip(unittest.TestCase):
    def test_force_strips_for_vision_model(self):
        """force=True：连"被认定支持识图"的 gpt-5.5 也强制清图、留诚实说明（反应式兜底专用）。"""
        msgs = [{"role": "user", "content": "看这张图", "images": ["data:image/png;base64,AAAA"]}]
        imagedesc.describe_images_for_textonly([{"type": "openai", "model": "gpt-5.5"}], msgs, force=True)
        self.assertEqual(msgs[0]["images"], [])
        self.assertIn("无法读取图片内容", msgs[0]["content"])
        self.assertIn("看这张图", msgs[0]["content"])  # 原正文保留

    def test_without_force_vision_model_untouched(self):
        """红线：默认(force=False)对视觉模型纹丝不动——绝不误伤真识图的模型。"""
        msgs = [{"role": "user", "content": "看图", "images": ["data:image/png;base64,AAAA"]}]
        imagedesc.describe_images_for_textonly([{"type": "openai", "model": "gpt-5.5"}], msgs)
        self.assertEqual(msgs[0]["images"], ["data:image/png;base64,AAAA"])
        self.assertEqual(msgs[0]["content"], "看图")


class TestRunAgentVisionRejectFallback(_RunAgentBase):
    def test_strips_then_retries_success(self):
        """识图拒收一次 → 把图转文字、重试，下次通了对话继续（用户无感、只见一条诚实状态）。"""
        self._install([
            ("raise", _http400(_SERDE)),
            ("yield", [{"type": "text", "text": "好的，按你说的处理。"}]),
        ])
        msgs = _umsgs_with_img()
        events = list(A.run_agent([_prov()], msgs))
        self.assertEqual(self.fake.calls, 2)                       # 真重试了一次
        self.assertEqual(self.fake.images_at_call, [True, False])  # 重试前确实把图清掉了
        self.assertTrue(any(e.get("type") == "status" and "看不了图" in e.get("text", "") for e in events))
        self.assertTrue(any(e.get("type") == "text" for e in events))
        self.assertTrue(any(e.get("type") == "done" for e in events))
        self.assertFalse(any(e.get("type") == "error" for e in events))  # 全程没报错
        self.assertEqual(msgs[0]["images"], [])                    # 图被清
        self.assertIn("红圈的叶子和枝桠删除", msgs[0]["content"])     # 原话保留、绝不丢

    def test_no_user_images_honest_error_no_retry(self):
        """没有可剥离的图（图来自工具结果等）→ 不重试，如实告知「不支持识图·跟用量/套餐无关」、绝不甩 Rust 报文。"""
        self._install([("raise", _http400(_SERDE))])
        msgs = [{"role": "user", "content": "看看屏幕"}]  # 无 images
        events = list(A.run_agent([_prov()], msgs))
        self.assertEqual(self.fake.calls, 1)
        err = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(err), 1)
        self.assertIn("不支持识图", err[0]["error"])
        # 仍要打消用户那句真机困惑「明明有很多额度、怎么老用不了」——说清跟用量/套餐无关（不是额度用尽）。
        self.assertIn("用量", err[0]["error"])
        # 但话术**刻意避开**「额度/限流/网络/密钥…」这些 friendlyError 触发词：这句要**原样透给用户**，一旦含「额度」
        # 就会被前端「翻人话」误劫持成「被限流或额度不足、过会儿再试」——正好把「不是额度问题」说反、还误导干等重试。
        for bad in ("额度", "限流", "网络", "密钥", "地区", "区域", "unknown variant", "HTTP 400"):
            self.assertNotIn(bad, err[0]["error"], f"识图拒收话术不该含「{bad}」（含则被前端 friendlyError 误劫持/泄 Rust 原文）")

    def test_after_emitted_honest_error_no_retry(self):
        """已经吐过字、随后才识图拒收 → 不能重发（会重复正文）→ 如实告知，不重试。"""
        self._install([
            ("yield_raise", ([{"type": "text", "text": "开头先说两句…"}], _http400(_SERDE))),
        ])
        msgs = _umsgs_with_img()
        events = list(A.run_agent([_prov()], msgs))
        self.assertEqual(self.fake.calls, 1)                      # 不重试
        self.assertTrue(any(e.get("type") == "text" for e in events))
        err = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(err), 1)
        self.assertIn("不支持识图", err[0]["error"])

    def test_unrelated_400_not_treated_as_vision_reject(self):
        """普通 400（上下文超长）→ 绝不剥图、绝不重试，走原有通用 400 报错。"""
        self._install([("raise", _http400('{"error":{"message":"context length exceeded"}}'))])
        msgs = _umsgs_with_img()
        events = list(A.run_agent([_prov()], msgs))
        self.assertEqual(self.fake.calls, 1)
        self.assertEqual(msgs[0]["images"], [_IMG])  # 图原样保留（不是识图拒收、不该动图）
        err = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(err), 1)
        self.assertIn("HTTP 400", err[0]["error"])

    def test_no_images_falls_back_to_next_provider(self):
        """识图拒收 + 没图可剥 + 有备用模型 → 切到备用把活干完（不卡死）。"""
        self._install([
            ("raise", _http400(_SERDE)),                        # 主模型：识图拒收、无图可剥
            ("yield", [{"type": "text", "text": "备用模型来答。"}]),  # 备用：成功
        ])
        msgs = [{"role": "user", "content": "看屏幕"}]  # 无 images
        events = list(A.run_agent([_prov(), _prov("backup", "http://y/v1")], msgs))
        self.assertEqual(self.fake.calls, 2)                    # 切到了备用
        self.assertTrue(any(e.get("type") == "done" for e in events))
        self.assertFalse(any(e.get("type") == "error" for e in events))

    def test_only_retries_once_then_honest(self):
        """连两次都识图拒收（极端：剥图后仍被拒）→ 只重试一次，第二次如实告知、绝不无限重试。"""
        # 每次都给**全新**的 HTTPError（真机每次尝试都是新响应、新正文；同一个对象的正文被 read 一次就空了）。
        self._install([("raise", _http400(_SERDE)), ("raise", _http400(_SERDE))])
        msgs = _umsgs_with_img()
        events = list(A.run_agent([_prov()], msgs))
        self.assertEqual(self.fake.calls, 2)  # 第1次拒→剥图重试；第2次仍拒→不再剥、如实报
        err = [e for e in events if e.get("type") == "error"]
        self.assertEqual(len(err), 1)
        self.assertIn("不支持识图", err[0]["error"])


if __name__ == "__main__":
    unittest.main()
