# -*- coding: utf-8 -*-
"""首响加速⑥行为测试（《首响加速升级优化方案》主张⑤·2026-08-24）：
连接重试实况钩子——注入后重试退避前发实况（用户看得见）；不注入＝静默零回归；cli_chat 真接线。"""
import io
import os
import time as _real_time
import unittest
import urllib.error
import urllib.request

from owlagent_engine import agent, agentretry


class _RaisingOpener:
    """每次 open 都抛指定 HTTP 码的假 opener（不联网、不真等）。"""

    def __init__(self, code):
        self.code = code
        self.opens = 0

    def open(self, req, timeout=None):
        self.opens += 1
        raise urllib.error.HTTPError(
            "http://stub.invalid/v1/chat/completions", self.code, "Err", {},
            io.BytesIO(b'{"error":{"message":"overloaded"}}'))


class _NoSleepTime:
    """只把 sleep 变成空转，其余 time.* 照旧走真模块（绝不全局篡改 time.sleep 污染别的用例）。"""

    @staticmethod
    def sleep(*_a, **_k):
        return None

    def __getattr__(self, k):
        return getattr(_real_time, k)


class TestRetryVisibility(unittest.TestCase):
    def tearDown(self):
        agent.set_retry_event_hook(None)  # 绝不污染其他用例

    def test_hook_fires_on_retry(self):
        seen = []
        agent.set_retry_event_hook(seen.append)
        req = urllib.request.Request("http://127.0.0.1:9/none", data=b"{}")
        try:
            agent._open_with_retry(req.full_url, req, timeout=1, tries=3)
            self.fail("closed port must fail")
        except Exception:
            pass
        self.assertEqual(len(seen), 2, "3 轮尝试退避 2 次、各报一次实况")
        self.assertIn("网络抖动", seen[0])
        self.assertIn("第 2 次尝试", seen[0])
        self.assertIn("第 3 次尝试", seen[1])

    def test_no_hook_silent_zero_regression(self):
        agent.set_retry_event_hook(None)  # 未注入＝静默旧行为（外部引擎调用方不设钩子）
        req = urllib.request.Request("http://127.0.0.1:9/none", data=b"{}")
        try:
            agent._open_with_retry(req.full_url, req, timeout=1, tries=2)
            self.fail("closed port must fail")
        except Exception:
            pass  # 静默失败、不抛非预期异常即零回归

    def test_cli_chat_wires_hook(self):
        with io.open("owlagent_engine/cli_chat.py", encoding="utf-8") as source:
            src = source.read()
        self.assertIn("set_retry_event_hook(lambda text: _emit(", src, "cli_chat 必须把实况钩子接进 status 事件流（用户才看得见重试）")

    # ── T111（2026-09-05）：529（对方过载）与 408（对方响应超时）也进重试名单 ──
    def _drive_http(self, code, tries):
        """用假 opener 驱动 _open_with_retry，返回 (实况列表, 实际 open 次数)。全程不联网、不真等。"""
        seen = []
        agent.set_retry_event_hook(seen.append)
        op = _RaisingOpener(code)
        snap_open, snap_time = agent.build_opener, agentretry.time
        snap_env = os.environ.get("OWLAGENT_NO_HTTPX")
        os.environ["OWLAGENT_NO_HTTPX"] = "1"  # 走 urllib 老路（池化路要真 httpx 客户端）
        agent.build_opener = lambda url: op
        agentretry.time = _NoSleepTime()
        try:
            req = urllib.request.Request("http://stub.invalid/v1/chat/completions", data=b"{}")
            with self.assertRaises(urllib.error.HTTPError) as caught:
                agent._open_with_retry(req.full_url, req, timeout=1, tries=tries)
            self.addCleanup(caught.exception.close)
        finally:
            agent.build_opener, agentretry.time = snap_open, snap_time
            if snap_env is None:
                os.environ.pop("OWLAGENT_NO_HTTPX", None)
            else:
                os.environ["OWLAGENT_NO_HTTPX"] = snap_env
        return seen, op.opens

    def test_529_overload_is_retried_with_short_budget(self):
        """529＝这家现在满负荷：进重试名单（至少退避重试 1 次），但用**短预算**——
        守着它等几分钟不如早点交给回退链换一家（改动前一次都不重试，这仍是净增）。"""
        seen, opens = self._drive_http(529, tries=12)
        self.assertGreaterEqual(len(seen), 1, "529 必须至少退避重试一次")
        self.assertIn("HTTP 529", seen[0])
        self.assertIn("过载", seen[0])
        self.assertEqual(opens, agentretry._OVERLOAD_TRIES, "529 走短预算，绝不占满 12 轮把用户晾几分钟")

    def test_408_timeout_is_retried(self):
        """408＝对方响应超时：纯超时，用完整预算（等一等多半能成）。"""
        seen, opens = self._drive_http(408, tries=3)
        self.assertGreaterEqual(len(seen), 1, "408 必须至少退避重试一次")
        self.assertIn("HTTP 408", seen[0])
        self.assertEqual(opens, 3)

    # ---- 「这个码算不算瞬时」唯一判据 is_transient_http：按事实分类，不按白名单枚举 ----
    # 下面两组样本是**故意挑成能互相分辨的**：
    #   · TRANSIENT 里 520~527/598/599/507/509 在老白名单实现下全是 False → 换回白名单这条会红；
    #   · PERMANENT 里 501/505/510/600/999 在朴素「>=500」实现下全是 True → 把判据写松这条会红。
    #   只留一组就分辨不出来了（这正是本轮复核在别处点名的「样本没有分辨力」）。
    TRANSIENT = (
        408, 429,                                   # 4xx 里仅有的两条：对方响应超时 / 限流
        500, 502, 503, 504, 529,                    # 老白名单里的 5xx，逐字保持原判
        507, 509,                                   # 存储不足 / 带宽超限：过会儿多半就好了
        520, 521, 522, 523, 524, 525, 526, 527,     # 边缘网关一族：源站不可达/连接超时/握手失败…
        598, 599,                                   # 代理侧读超时 / 连接超时
    )
    PERMANENT = (
        501, 505, 510,                              # 「我永远不做这件事」：重发一万次也一样
        400, 401, 403, 404, 405, 409, 413, 422,     # 请求本身的毛病
        200, 301,                                   # 压根不是错
        600, 999,                                   # 非标准码：语义未知，保守判非瞬时
    )

    def test_transient_judge_says_yes_to_every_server_side_hiccup(self):
        for code in self.TRANSIENT:
            self.assertTrue(agentretry.is_transient_http(code),
                            "HTTP %s 是服务端/限流侧的瞬时故障，必须算可重试" % code)

    def test_transient_judge_says_no_to_permanent_and_client_side(self):
        for code in self.PERMANENT:
            self.assertFalse(agentretry.is_transient_http(code),
                             "HTTP %s 重发无意义，绝不能算瞬时" % code)

    def test_transient_judge_never_guesses_on_garbage(self):
        """拿不到码就别猜——None/空串/字母串一律判非瞬时（未知不等于坏，也不等于好）。"""
        for junk in (None, "", "abc", object()):
            self.assertFalse(agentretry.is_transient_http(junk))
        self.assertTrue(agentretry.is_transient_http("503"), "数字字符串照常认得出")

    def test_gateway_hiccup_is_actually_retried_end_to_end(self):
        """520（边缘网关抖动）真跑 _open_with_retry：必须退避重试，不是只有判据认得。"""
        seen, opens = self._drive_http(520, tries=3)
        self.assertGreaterEqual(len(seen), 1, "520 必须至少退避重试一次（老白名单下这里是 0）")
        self.assertIn("HTTP 520", seen[0])
        self.assertEqual(opens, 3)

    def test_permanent_5xx_is_not_retried_end_to_end(self):
        """501（对方不实现这个方法）真跑：一次就抛，绝不白等三轮。"""
        seen, opens = self._drive_http(501, tries=3)
        self.assertEqual(seen, [], "501 不该有任何重试实况")
        self.assertEqual(opens, 1, "501 只开一次连接就如实抛上去")

    def test_gateway_hiccup_does_not_permanently_kill_prompt_cache(self):
        """一次 520 抖动只记「疑犯」，断点照带；同一家再撞一次才定罪。

        这是 C16 第二轮复核留下的未做项：520 不在老白名单里，于是走「就地定罪」那一档——
        一次网关抖动就把本进程后续对这台主机的提示词缓存永久关掉，还不打一个字。
        """
        from owlagent_engine import anthropic_chat as ac
        url = "https://gw.stub.invalid/v1/messages"
        ac.reset_no_cache()
        try:
            ac.note_cache_fallback(url, 520)
            self.assertTrue(ac.wants_cache(url), "一次网关抖动不该把缓存永久关掉（只记疑犯）")
            ac.note_cache_fallback(url, 520)
            self.assertFalse(ac.wants_cache(url), "同一家再撞一次才定罪——这条能力不许一起丢掉")
        finally:
            ac.reset_no_cache()

    def test_unknown_field_shape_still_convicted_on_first_hit(self):
        """400 这类「不认识这个字段」的典型形状：照旧一次定罪，与改动前逐字节一致（不许弱化）。"""
        from owlagent_engine import anthropic_chat as ac
        url = "https://picky.stub.invalid/v1/messages"
        ac.reset_no_cache()
        try:
            ac.note_cache_fallback(url, 400)
            self.assertFalse(ac.wants_cache(url), "400 是「不认这个字段」的形状，第一次就该定罪")
        finally:
            ac.reset_no_cache()


if __name__ == "__main__":
    unittest.main()
