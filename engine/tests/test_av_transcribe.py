# -*- coding: utf-8 -*-
"""门禁：对话上传的音/视频附件 → 本地 ASR 逐字转写（06 篇 §四「语音：语音转文字」）。

用户铁律「上传各类文件都要能读」——PDF/Word/Excel/PPT/txt 早已能读，音频/视频语音是最后补上的一类。
原先 enrich / read_file 两处对音视频都只留「下一步就接上」占位（音频甚至误落到「另存为 .docx」的错误提示）。
本模块把「真转写」钉成常驻断言：
  ① enrich：上传 mp3 → transcribe_file 的逐字稿带「【音视频…语音逐字转写】」抬头注入 f["text"]（模型直接读到）；
  ② 视频 mp4 同样转（取音轨语音）；
  ③ 本地 ASR 没跑 / 没人声（transcribe_file 返回 (None, 原因)）→ 诚实告知「但…」、绝不假装成逐字稿、绝不编造；
  ④ transcribe_file 抛异常 → 兜住、给诚实提示、绝不带崩整轮（用户：绝不报错卡住）；
  ⑤ 超大逐字稿 → 落盘 + 有界内联 + 指 read_file（f["text"] 出现「完整内容已存到」指路），完整内容不丢；
  ⑥ 音视频不进通用上传清单（守既有约定 test_image_and_av_not_stashed）；
  ⑦ read_file 直接读音视频路径 → 同样转写（与 enrich 共用一处逻辑 _av_transcript_block）；
  ⑧ 绝不再出现旧「下一步就接上」占位、绝不给音频「另存为 .docx」的错误提示。
全程离线：monkeypatch videotranscribe.transcribe_file，绝不真跑 ffmpeg/ASR、绝不连网。
"""
import base64
import os
import shutil
import tempfile
import unittest

from owlagent_engine import tools, videotranscribe


def _data_url(mime, raw):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


class _Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_avtest_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._orig_tf = videotranscribe.transcribe_file
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        tools._READ_SERVED.clear()

    def tearDown(self):
        videotranscribe.transcribe_file = self._orig_tf
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._UPLOADED_FILES.clear()
        tools._UPLOADED_PDFS.clear()
        tools._READ_SERVED.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)


class TestAvTranscribeAttachment(_Base):
    def test_mp3_upload_transcribed_into_text(self):
        seen = {}

        def fake_tf(path):
            seen["path"] = str(path)
            with open(path, "rb") as fh:  # 确认转写拿到的是真落盘的原始字节
                seen["bytes"] = fh.read()
            return ("这是这段录音里说的话：报价十二万、下周签合同。", "")

        videotranscribe.transcribe_file = fake_tf
        f = {"name": "客户录音.mp3", "mime": "audio/mpeg",
             "dataUrl": _data_url("audio/mpeg", b"ID3-fake-audio-bytes")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "听听这段录音说了啥", "files": [f]}])
        self.assertIn("语音逐字转写", f["text"], "音频上传应注入逐字转写文本块")
        self.assertIn("报价十二万", f["text"], "逐字稿正文应进 f[text]、模型直接读到")
        self.assertIn("客户录音.mp3", f["text"], "抬头带原文件名")
        self.assertEqual(seen["bytes"], b"ID3-fake-audio-bytes", "转写拿到的是真落盘的原始字节")

    def test_mp4_video_transcribed(self):
        videotranscribe.transcribe_file = lambda p: ("视频里讲的内容：产品三大卖点。", "")
        f = {"name": "宣传片.mp4", "mime": "video/mp4",
             "dataUrl": _data_url("video/mp4", b"\x00\x00\x00\x18ftypmp42")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "视频讲了啥", "files": [f]}])
        self.assertIn("三大卖点", f["text"], "视频取音轨语音转写")
        self.assertIn("语音逐字转写", f["text"])

    def test_asr_down_honest_no_fabrication(self):
        # transcribe_file 真实返回：本地 ASR 没跑 → (None, "本地转写引擎(ASR)未运行")
        videotranscribe.transcribe_file = lambda p: (None, "本地转写引擎(ASR)未运行")
        f = {"name": "会议.m4a", "mime": "audio/mp4", "dataUrl": _data_url("audio/mp4", b"fake-m4a")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertIn("会议.m4a", f["text"])
        self.assertIn("未运行", f["text"], "ASR 没跑要如实告知")
        self.assertNotIn("语音逐字转写", f["text"], "没转出来就绝不套逐字稿抬头假装有内容")
        self.assertNotIn(".docx", f["text"], "绝不给音频「另存为 .docx」这种驴唇不对马嘴的旧提示")

    def test_no_speech_reports_honestly(self):
        videotranscribe.transcribe_file = lambda p: (None, "没转写出文字（可能没有人声）")
        f = {"name": "静音.mp3", "mime": "audio/mpeg", "dataUrl": _data_url("audio/mpeg", b"silence")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertIn("没转写出文字", f["text"], "没人声要如实说、绝不编造逐字稿")
        self.assertNotIn("语音逐字转写", f["text"])

    def test_transcribe_exception_does_not_crash(self):
        def boom(p):
            raise RuntimeError("ffmpeg 崩了")

        videotranscribe.transcribe_file = boom
        f = {"name": "坏文件.wav", "mime": "audio/wav", "dataUrl": _data_url("audio/wav", b"RIFF-fake")}
        # 绝不抛：整条 enrich 照常返回、给出诚实兜底文本
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertIn("坏文件.wav", f["text"])
        self.assertNotIn("语音逐字转写", f["text"], "转写异常时不套逐字稿抬头")

    def test_huge_transcript_spilled(self):
        big = "喂" * (tools._ATTACH_TEXT_INLINE_MAX + 5000)
        videotranscribe.transcribe_file = lambda p: (big, "")
        f = {"name": "长会议.mp3", "mime": "audio/mpeg", "dataUrl": _data_url("audio/mpeg", b"long-audio")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "转写", "files": [f]}])
        self.assertIn("语音逐字转写", f["text"])
        self.assertIn("完整内容已存到", f["text"], "超大逐字稿落盘 + 指 read_file 翻完整篇，绝不悄悄截断")
        self.assertLess(len(f["text"]), len(big), "内联只留前一截，不把整篇灌进对话（防撑爆上下文）")

    def test_av_not_registered_in_upload_list(self):
        videotranscribe.transcribe_file = lambda p: ("内容", "")
        f = {"name": "录音.mp3", "mime": "audio/mpeg", "dataUrl": _data_url("audio/mpeg", b"aud")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertIsNone(tools._match_uploaded_file_by_name("录音.mp3"),
                          "音视频不进通用上传清单（逐字稿已直接内联、无需 read_file；守既有约定）")

    def test_read_file_on_audio_path_transcribes(self):
        # 落一个真音频文件到受管根，read_file 直接读它 → 走转写（与 enrich 共用 _av_transcript_block）
        p = os.path.join(self._tmp, "现场.wav")
        with open(p, "wb") as fo:
            fo.write(b"RIFF-xxxx")
        got = {}

        def fake_tf(path):
            got["path"] = str(path)
            return ("现场录音逐字内容。", "")

        videotranscribe.transcribe_file = fake_tf
        out = tools.tool_read_file({"path": p})
        self.assertIn("语音逐字转写", out)
        self.assertIn("现场录音逐字内容", out)
        self.assertNotIn("下一步", out, "绝不再出现旧占位「下一步就接上」")

    def test_read_file_audio_asr_down_honest(self):
        p = os.path.join(self._tmp, "无引擎.mp3")
        with open(p, "wb") as fo:
            fo.write(b"ID3-x")
        videotranscribe.transcribe_file = lambda path: (None, "本地转写引擎(ASR)未运行")
        out = tools.tool_read_file({"path": p})
        self.assertIn("未运行", out)
        self.assertNotIn("语音逐字转写", out, "没转出来不套抬头")


if __name__ == "__main__":
    unittest.main()
