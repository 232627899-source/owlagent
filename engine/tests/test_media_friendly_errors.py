# -*- coding: utf-8 -*-
"""门禁：视频 / 音乐 / 语音三路的报错「翻人话」不再把「参数 / 音色 / 歌词」非法冤枉成「密钥无效」。

背景（承 #444/#445 同一类坑）：这三个 _friendly_*_error 早先都拿裸 "invalid" 当密钥信号，
可媒体接口（火山方舟 / MiniMax / 灵刻）里「音色 voice_id 不存在」「歌词过长」「参数非法」
的报错正正都带 "invalid" 字样——于是一律被说成「密钥无效，去重新配置」，把用户支去白重扫
一把本来没问题的密钥，跟真病根（换个音色 / 精简歌词 / 改个参数）南辕北辙。

根治（与 _friendly_image_error 同款写法）：只有确带 "key / 密钥 / 鉴权 / 401 / 403 / api key…"
语境的错误才算密钥问题；裸 "invalid" 让音色 / 克隆 / 歌词分支各自接住，接不住也只如实回原文，
绝不冤成「密钥无效」。本门禁离线钉死这条约定，防日后有人把裸 "invalid" 又加回去。
"""
import unittest

from owlagent_engine import tools


def _v(s):
    return tools._friendly_video_error(RuntimeError(s))


def _m(s):
    return tools._friendly_music_error(RuntimeError(s))


def _s(s):
    return tools._friendly_speech_error(RuntimeError(s))


class TestVideoFriendlyError(unittest.TestCase):
    def test_bad_param_invalid_not_mislabeled_as_key(self):
        # 裸 invalid（分辨率等参数非法）绝不说成「密钥无效」，如实回原文即可。
        r = _v("视频接口 400：invalid resolution 4096x4096")
        self.assertNotIn("密钥", r)
        self.assertIn("视频生成失败", r)

    def test_real_auth_still_key(self):
        # 零回归：真鉴权错仍如实指向密钥。
        for s in ("视频接口 401：invalid api key", "HTTP 403 Forbidden",
                  "鉴权失败：signature mismatch", "AK/SK invalid"):
            self.assertIn("密钥", _v(s), s)

    def test_rate_limit_untouched(self):
        self.assertIn("限流", _v("429 Too Many Requests rate limit"))

    def test_insufficient_balance_gets_clean_message(self):
        # 与音乐/语音对齐：余额不足的视频报错也给干净人话，绝不掉到兜底泄原始英文/状态码。
        r = _v("视频接口 400：insufficient balance, please recharge")
        self.assertIn("余额", r)
        self.assertNotIn("视频生成失败", r)  # 不是兜底分支
        self.assertNotIn("密钥", r)


class TestMusicFriendlyError(unittest.TestCase):
    def test_lyrics_too_long_not_key(self):
        # 歌词过长报的正是 "invalid params ... lyrics too long"——该落到歌词分支，绝不说成密钥。
        r = _m("invalid params: lyrics too long, exceed 3000")
        self.assertNotIn("密钥", r)
        self.assertIn("歌词", r)

    def test_real_auth_still_key(self):
        for s in ("音乐接口 401：invalid api key", "鉴权失败", "HTTP 403 no permission"):
            self.assertIn("密钥", _m(s), s)

    def test_insufficient_balance_untouched(self):
        self.assertIn("余额", _m("insufficient balance, please recharge"))


class TestImageFriendlyError(unittest.TestCase):
    """生图报错翻人话（用户 2026-07-17 真机：一键配图撞海外生图额度用尽，
    返回 HTTP 429 的一坨英文 JSON `usage_limit_reached`）——必须翻成人话（额度用完/换模型），
    绝不把英文错误类型 / 状态码 / JSON 甩给用户。"""

    def _i(self, s):
        return tools._friendly_image_error(RuntimeError(s))

    def test_usage_limit_reached_is_quota(self):
        r = self._i('HTTP 429: {"error":{"type":"usage_limit_reached",'
                    '"message":"The usage limit has been reached","plan_type":"free"}}')
        self.assertIn("额度", r)                       # 翻成「额度用完/被限流」的人话
        self.assertNotIn("usage_limit_reached", r)      # 绝不把英文错误类型甩给用户
        self.assertNotIn("429", r)                      # 绝不把冷冰冰的状态码甩给用户
        self.assertNotIn("{", r)                        # 绝不把原始 JSON 甩给用户

    def test_plain_429_rate_limit_is_quota(self):
        self.assertIn("额度", self._i("HTTP 429 Too Many Requests"))

    def test_real_auth_still_key(self):
        # 零回归：真鉴权错仍如实指向密钥（401 分支先于额度分支命中）。
        self.assertIn("密钥", self._i("HTTP 401: invalid api key"))


class TestSpeechFriendlyError(unittest.TestCase):
    def test_bad_voice_id_not_key(self):
        # MiniMax 家规 HTTP 恒 200 看 base_resp：坏音色报 "错误 2039：invalid params, voice_id..."
        r = _s("MiniMax 语音接口错误 2039：invalid params, voice_id not exist")
        self.assertNotIn("密钥", r)
        self.assertIn("音色", r)

    def test_clone_required_not_key(self):
        # 灵刻克隆类模型（speech-2.8）如实抛「请先选择一个克隆音色」——该落到克隆分支引导换免克隆 TTS。
        r = _s("请先选择一个克隆音色")
        self.assertNotIn("密钥", r)
        self.assertIn("克隆", r)

    def test_real_auth_still_key(self):
        for s in ("语音接口 401：invalid api key", "鉴权失败", "HTTP 403 Forbidden"):
            self.assertIn("密钥", _s(s), s)

    def test_missing_groupid_still_flagged(self):
        # 零回归：缺 GroupId 仍走密钥/权限那条（含 GroupId 提示）。
        self.assertIn("GroupId", _s("group id missing"))

    def test_rate_limit_untouched(self):
        self.assertIn("限流", _s("429 rate limit / quota"))


if __name__ == "__main__":
    unittest.main()
