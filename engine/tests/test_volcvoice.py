# -*- coding: utf-8 -*-
"""门禁：火山方舟豆包语音（openspeech）适配器——语音合成(TTS·走 HTTP) + 语音识别(ASR·走 WebSocket) 的接入与接线。

用户 2026-07-08 场景：火山方舟一旦填好密钥，豆包语音合成(doubao-seed-tts-2.0) 与豆包语音识别
(doubao-seed-asr-2.0) 都要能用。火山**语音**不在 ark 对话主机上，而在 openspeech.bytedance.com，
协议跟 ark/MiniMax/灵刻都不一套。本门禁离线钉死（拿不到真密钥，只证请求构造与响应解析自洽）：

  ① is_volces 只认火山（ark.*.volces.com / openspeech.bytedance.com），不误伤 MiniMax/灵刻/OpenAI；
  ② _split_creds：单串密钥→X-Api-Key；「App:Token」一对→X-Api-App-Id/App-Key + X-Api-Access-Key；含 // 的不拆；
  ③ TTS：POST /api/v3/plan/tts/unidirectional（官方文档「计划(plan)」路径·用户 2026-07-08 给的接入文档就是它），
     头带 X-Api-Resource-Id 按**音色版本**推（_moon_/_mars_→seed-tts-1.0；_uranus_/saturn_→seed-tts-2.0；
     S_→seed-icl-2.0；传错版本报 55000000 版本不匹配·用户真机根因），body req_params.{text,speaker,audio_params}，
     逐行读 NDJSON、把 code==0 的 base64 音频拼成整条 mp3，收到 code=20000000 收尾；
  ④ TTS 首路(plan)若 404 自动退旧路径 /api/v3/tts/unidirectional 兜底（老账号变体）；
  ⑤ TTS 鉴权失败(401/403) 附「可按 App ID:Access Token 填密钥」的可执行提示；错误行(55000000 资源不匹配)如实抛；
  ⑥ ASR：WSS /api/v3/plan/sauc/bigmodel_nostream（方舟 Agent Plan 语音识别·官方文档《火山方舟_接入语音模型》，
     用户 2026-07-08 提供），握手头带 X-Api-Key=**方舟专属密钥**(与对话/合成同一把) + X-Api-Resource-Id=
     volc.seedasr.sauc.duration + X-Api-Sequence=-1；WebSocket 二进制帧内套火山自有分帧：首帧 CLIENT_FULL(音频元信息+
     识别配置)，逐段 CLIENT_AUDIO，末段负序列号收尾；服务端 SERVER_FULL(is_last) 回结果、SERVER_ERROR 带 code；
     识别文字取 result.text / 拼 utterances；data: 前缀自动剥。
     （早前 #557/#558 错把 ASR 打成**非 plan** 的极速版 HTTP 端点 /api/v3/auc/.../flash 致方舟密钥 401 而误判「语音要单独
     一把密钥」；实为端点用错——TTS 一直用对了 plan 端点故能出声，ASR 换回 plan WebSocket 端点后同一把方舟密钥即通。）
  ⑦ 接线：tts.generate_speech / list_speech_voices 遇火山地址改走本适配器（非火山零回归）；
  ⑧ CLI `asr`：火山地址+录音→result.text；非火山/缺配置/缺录音/识别失败一律 error（后端据此退回本机免费识别·麦克风绝不哑）。

全程离线：TTS 把 volcvoice.build_opener 换成假 opener 回桩 NDJSON；ASR 走 WebSocket，把 socket.create_connection /
_ssl_context（随包证书库）换成假 socket（按客户端 Sec-WebSocket-Key 自算 Accept 回 101、吐预置火山二进制响应帧），不真联网。
真出字的端到端往返用真实方舟密钥对活端点验过（WebSocket 二进制往返难在纯离线全真跑，故编解码/分帧/收发/握手在此逐字节钉死）。
"""
import argparse
import base64
import contextlib
import gzip
import hashlib
import io
import json
import struct
import sys
import unittest
import urllib.error

from owlagent_engine import volcvoice, tts, cli


_ARK = "https://ark.cn-beijing.volces.com/api/v3"


def _ndjson(chunks, end_code=20000000, extra=None):
    """拼火山单向流式合成的 NDJSON：每个 chunk 一行 {code:0,data:<base64>}，可插 extra 行，末尾 end_code 收尾行。"""
    lines = []
    for c in chunks:
        lines.append(json.dumps({"code": 0, "message": "", "data": base64.b64encode(c).decode("ascii")}).encode("utf-8") + b"\n")
    for x in (extra or []):
        lines.append(json.dumps(x).encode("utf-8") + b"\n")
    if end_code is not None:
        lines.append(json.dumps({"code": end_code, "message": "ok"}).encode("utf-8") + b"\n")
    return lines


class _Resp:
    """假响应：TTS 走 __iter__（逐行 NDJSON），ASR 走 read()+getheader（一问一答 + 状态头）。"""

    def __init__(self, lines=None, body=None, headers=None):
        self._lines = lines
        self._body = body
        self._headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        return iter(self._lines or [])

    def read(self, n=-1):
        return self._body if self._body is not None else b""

    def getheader(self, name, default=None):
        return self._headers.get(name, default)


class _Opener:
    """按传入 responder(opener,url,headers,body) 回 _Resp 或抛错；记录每次调用(URL/头/体)供断言。"""

    def __init__(self, responder):
        self.calls = []
        self._r = responder

    def open(self, req, timeout=None):
        url = req.full_url
        hdrs = {str(k).lower(): v for k, v in dict(req.headers).items()}  # urllib 会 .capitalize() 头名，统一转小写再断言
        data = getattr(req, "data", None)
        body = json.loads(data.decode("utf-8")) if data else None
        self.calls.append({"url": url, "headers": hdrs, "body": body})
        return self._r(self, url, hdrs, body)


class _PatchOpener:
    """混入：临时把 volcvoice.build_opener 换成回 self.op 的假 opener。"""

    def _install(self, responder):
        self.op = _Opener(responder)
        self._orig_bo = volcvoice.build_opener
        volcvoice.build_opener = lambda url: self.op

    def tearDown(self):
        if getattr(self, "_orig_bo", None) is not None:
            volcvoice.build_opener = self._orig_bo


class TestVolcDetect(unittest.TestCase):
    def test_is_volces_true(self):
        self.assertTrue(volcvoice.is_volces(_ARK))
        self.assertTrue(volcvoice.is_volces("https://openspeech.bytedance.com/api/v3/tts/unidirectional"))
        self.assertTrue(volcvoice.is_volces("https://ark.cn-shanghai.volces.com/api/v3"))

    def test_is_volces_false_for_others(self):
        for u in ("https://api.minimaxi.com/v1", "https://api.lk666.ai/v1", "https://api.openai.com/v1", "", None):
            self.assertFalse(volcvoice.is_volces(u), u)


class TestVolcCreds(unittest.TestCase):
    def test_single_key(self):
        self.assertEqual(volcvoice._split_creds("ark-key-abc123"), ("ark-key-abc123", None, None))

    def test_compound_pair(self):
        self.assertEqual(volcvoice._split_creds("APPID123:TOKEN456"), (None, "APPID123", "TOKEN456"))

    def test_url_like_not_split(self):
        # 含 // 的（像 URL）不当一对拆，整串当单密钥
        self.assertEqual(volcvoice._split_creds("https://x.com/k")[0], "https://x.com/k")

    def test_resource_by_voice(self):
        # Resource-Id 按**音色**推、与音色版本对上（否则 55000000 版本不匹配）——用户 2026-07-08 真机踩到的根因。
        self.assertEqual(volcvoice._tts_resource("zh_female_shuangkuaisisi_moon_bigtts"), "seed-tts-1.0")  # moon＝1.0 家族
        self.assertEqual(volcvoice._tts_resource("zh_male_M100_mars_bigtts"), "seed-tts-1.0")  # mars 也是 1.0
        self.assertEqual(volcvoice._tts_resource("zh_female_vv_uranus_bigtts"), "seed-tts-2.0")  # uranus＝2.0
        self.assertEqual(volcvoice._tts_resource("saturn_anything"), "seed-tts-2.0")  # saturn 前缀＝2.0
        self.assertEqual(volcvoice._tts_resource("S_abc123"), "seed-icl-2.0")  # S_ 开头＝声音复刻

    def test_resource_by_model_fallback_only_when_no_voice(self):
        # 没给音色时才退回按模型名兜底（给了音色就一切听音色的，见 test_resource_follows_voice_not_model）
        self.assertEqual(volcvoice._tts_resource("", "doubao-seed-tts-1.0"), "seed-tts-1.0")
        self.assertEqual(volcvoice._tts_resource("", "doubao-seed-tts-2.0"), "seed-tts-2.0")
        self.assertEqual(volcvoice._tts_resource(""), "seed-tts-2.0")  # 全空兜底 2.0

    def test_resource_follows_voice_not_model(self):
        # 用户真机根因：配 2.0 模型却用 moon(1.0) 音色——必须听**音色**的，resource 跟音色走、不跟模型走。
        self.assertEqual(volcvoice._tts_resource("zh_female_shuangkuaisisi_moon_bigtts", "doubao-seed-tts-2.0"), "seed-tts-1.0")


class TestVolcTts(_PatchOpener, unittest.TestCase):
    def test_happy_request_and_concat(self):
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([b"AAAA", b"BBBB"])))
        out = volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好世界")
        self.assertEqual(base64.b64decode(out["b64"]), b"AAAABBBB")
        self.assertEqual(out["mime"], "audio/mpeg")
        self.assertEqual(out["ext"], "mp3")
        call = self.op.calls[0]
        self.assertTrue(call["url"].startswith("https://openspeech.bytedance.com"), "火山语音固定打 openspeech，不打 ark")
        self.assertTrue(call["url"].endswith("/api/v3/plan/tts/unidirectional"), "首打官方文档的 plan 路径")
        self.assertEqual(call["headers"]["x-api-key"], "K")
        # doubao-seed-tts-2.0 模型不指定音色→默认用 2.0(uranus) 音色→resource 必随音色＝seed-tts-2.0
        # （用户 2026-07-08 根因修复：默认音色跟模型版本走，2.0 账号绝不再误发 1.0 音色致 403）。
        self.assertEqual(call["headers"]["x-api-resource-id"], "seed-tts-2.0")
        self.assertIn("x-api-request-id", call["headers"])
        rp = call["body"]["req_params"]
        self.assertEqual(rp["text"], "你好世界")
        self.assertEqual(rp["speaker"], "zh_female_vv_uranus_bigtts")  # 2.0 模型不传音色→默认薇薇 VV（2.0 音色）
        self.assertEqual(rp["audio_params"]["format"], "mp3")
        self.assertEqual(rp["audio_params"]["sample_rate"], 24000)

    def test_custom_voice_used_as_speaker(self):
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([b"X"])))
        volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "嗨", voice_id="zh_male_wennuanahu_moon_bigtts")
        self.assertEqual(self.op.calls[0]["body"]["req_params"]["speaker"], "zh_male_wennuanahu_moon_bigtts")

    def test_unparseable_stream_surfaces_real_content(self):
        # 诚实红线（2026-07-20 排障实证）：流里全是无法解析的行、一段音频都没有时，绝不报笼统「空音频」——
        # 必须把第一行原始返回抛出来（真实原因一眼可见：可能是代理错误页/平台报错页/乱码）。
        self._install(lambda op, url, h, b: _Resp(lines=[b"<html>502 Bad Gateway</html>", b"not json"]))
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        self.assertIn("无法解析", str(cm.exception))
        self.assertIn("<html>502 Bad Gateway</html>", str(cm.exception))

    def test_default_voice_follows_model_20(self):
        # 用户 2026-07-08 真机根因修复：doubao-seed-tts-2.0 账号不指定音色→默认用 2.0(uranus)音色→资源 seed-tts-2.0
        # （旧版默认发 moon(1.0) 音色→资源 1.0→2.0 账号没开 1.0→403 Forbidden）。
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([b"OK"])))
        volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        call = self.op.calls[0]
        self.assertEqual(call["body"]["req_params"]["speaker"], "zh_female_vv_uranus_bigtts")
        self.assertEqual(call["headers"]["x-api-resource-id"], "seed-tts-2.0")

    def test_default_voice_follows_model_10(self):
        # doubao-seed-tts-1.0 账号不指定音色→默认 moon 音色→资源 seed-tts-1.0（1.0 账号照常能用）。
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([b"OK"])))
        volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-1.0", "你好")
        call = self.op.calls[0]
        self.assertEqual(call["body"]["req_params"]["speaker"], "zh_female_shuangkuaisisi_moon_bigtts")
        self.assertEqual(call["headers"]["x-api-resource-id"], "seed-tts-1.0")

    def test_compound_key_uses_appid_accesskey(self):
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([b"Y"])))
        volcvoice.generate_speech("https://openspeech.bytedance.com", "APPID:TOKEN", "doubao-seed-tts-2.0", "嗨")
        h = self.op.calls[0]["headers"]
        self.assertEqual(h["x-api-app-id"], "APPID")
        # 「App:Token」一对：App 值两个叫法都给（openspeech 不同接口分别认 App-Id / App-Key 之一，两个都给才稳）——
        # 用户 2026-07-08 真机 401 后的根治：语音要用语音技术控制台的 App ID:Access Token，这一对要打得足够全。
        self.assertEqual(h["x-api-app-key"], "APPID")
        self.assertEqual(h["x-api-access-key"], "TOKEN")
        self.assertNotIn("x-api-key", h)

    def test_error_code_line_raises(self):
        self._install(lambda op, url, h, b: _Resp(lines=[json.dumps({"code": 55000000, "message": "resource ID is mismatched"}).encode("utf-8") + b"\n"]))
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        self.assertIn("55000000", str(cm.exception))

    def test_404_on_plan_falls_back_to_legacy_path(self):
        # 官方 plan 路径若某老账号 404，自动退旧的 /api/v3/tts/unidirectional 兜底（先打 plan，见 _tts_segment）。
        def resp(op, url, h, b):
            if url.endswith("/api/v3/plan/tts/unidirectional"):
                raise urllib.error.HTTPError(url, 404, "Not Found", {}, io.BytesIO(b""))
            return _Resp(lines=_ndjson([b"XY"]))

        self._install(resp)
        out = volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        self.assertEqual(base64.b64decode(out["b64"]), b"XY")
        self.assertTrue(self.op.calls[0]["url"].endswith("/api/v3/plan/tts/unidirectional"), "先打官方 plan 路径")
        self.assertTrue(self.op.calls[-1]["url"].endswith("/api/v3/tts/unidirectional"), "plan 404 后退旧路径兜底")

    def test_401_error_carries_actionable_hint(self):
        def resp(op, url, h, b):
            raise urllib.error.HTTPError(url, 401, "Unauthorized", {}, io.BytesIO(b'{"message":"app key not found"}'))

        self._install(resp)
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        msg = str(cm.exception)
        self.assertIn("401", msg)
        self.assertIn("App ID", msg)  # 附上「按 App ID:Access Token 填密钥」的可执行提示
        self.assertEqual(len(self.op.calls), 1, "非 404 不做路径重试")

    def test_403_hint_names_voice_version_mismatch(self):
        # 用户 2026-07-08：403 的真正根因是「音色版本 vs 账号已开通资源」对不上——提示要点到「版本」，别只笼统说没开通。
        def resp(op, url, h, b):
            raise urllib.error.HTTPError(url, 403, "Forbidden", {}, io.BytesIO(b'{"message":"forbidden"}'))

        self._install(resp)
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        msg = str(cm.exception)
        self.assertIn("403", msg)
        self.assertIn("版本", msg)  # 指向「音色版本」这个真正根因，而非笼统的「没开通语音服务」

    def test_empty_audio_raises(self):
        self._install(lambda op, url, h, b: _Resp(lines=_ndjson([])))  # 只有收尾行、没有音频数据
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        self.assertIn("空", str(cm.exception))


# ─── 火山 ASR·WebSocket 离线桩：构造火山内层二进制帧、包成 WS 帧、并自算握手 Accept 回 101 ──────────
def _wav_bytes(rate=16000, bits=16, ch=1, data=b"\x00\x00"):
    """凑一段最小合法 PCM WAV（供 _wav_meta 读 rate/bits/channel）。"""
    byte_rate = rate * ch * bits // 8
    block_align = ch * bits // 8
    return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
            + b"fmt " + struct.pack("<IHHIIHH", 16, 1, ch, rate, byte_rate, block_align, bits)
            + b"data" + struct.pack("<I", len(data)) + data)


def _volc_server_full(obj, is_last=True):
    """构造一帧火山 SERVER_FULL_RESPONSE 内层负载：flags 置 is_last(不带 seq)，头后 payload_size(>I)+gzip(json)。
    供 volcvoice._asr_parse_frame 解出 (0, is_last, obj)。"""
    flags = 0b0010 if is_last else 0b0000
    body = gzip.compress(json.dumps(obj).encode("utf-8"))
    header = bytes([(0b0001 << 4) | 1, (0b1001 << 4) | flags, (0b0001 << 4) | 0b0001, 0x00])
    return header + struct.pack(">I", len(body)) + body


def _volc_server_error(code, obj=None):
    """构造一帧火山 SERVER_ERROR_RESPONSE 内层负载：头后 code(>i)+size(>I)+gzip(json)（供 _asr_parse_frame 取 code）。"""
    body = gzip.compress(json.dumps(obj or {}).encode("utf-8"))
    header = bytes([(0b0001 << 4) | 1, (0b1111 << 4) | 0, (0b0001 << 4) | 0b0001, 0x00])
    return header + struct.pack(">i", code) + struct.pack(">I", len(body)) + body


def _ws_server_wrap(inner, opcode=0x2):
    """把内层负载包成【服务端】WebSocket 帧（服务器→客户端不掩码）。"""
    n = len(inner)
    out = bytearray([0x80 | opcode])
    if n < 126:
        out.append(n)
    elif n < 65536:
        out.append(126)
        out += struct.pack(">H", n)
    else:
        out.append(127)
        out += struct.pack(">Q", n)
    out += inner
    return bytes(out)


def _client_ws_binary_payloads(sent):
    """从客户端发出的字节流里跳过 HTTP 握手，逐个解出【已解掩码】的二进制帧应用负载（火山内层帧）。"""
    i = bytes(sent).find(b"\r\n\r\n")
    buf = bytes(sent)[i + 4:] if i >= 0 else bytes(sent)
    out, p = [], 0
    while p + 2 <= len(buf):
        b0, b1 = buf[p], buf[p + 1]
        opcode = b0 & 0x0f
        masked = b1 & 0x80
        length = b1 & 0x7f
        p += 2
        if length == 126:
            length = struct.unpack(">H", buf[p:p + 2])[0]
            p += 2
        elif length == 127:
            length = struct.unpack(">Q", buf[p:p + 8])[0]
            p += 8
        mask = b""
        if masked:
            mask = buf[p:p + 4]
            p += 4
        payload = bytes(buf[p:p + length])
        p += length
        if masked and mask:
            payload = bytes(c ^ mask[j & 3] for j, c in enumerate(payload))
        if opcode == 0x2:
            out.append(payload)
    return out


def _decode_volc_client_frame(inner):
    """解客户端火山内层帧 → (message_type, flags, seq, body[已 gunzip])。"""
    header_size = inner[0] & 0x0f
    message_type = inner[1] >> 4
    flags = inner[1] & 0x0f
    compression = inner[2] & 0x0f
    p = header_size * 4
    seq = struct.unpack(">i", inner[p:p + 4])[0]
    p += 4
    size = struct.unpack(">I", inner[p:p + 4])[0]
    p += 4
    body = inner[p:p + size]
    if compression == 0b0001:
        body = gzip.decompress(body)
    return message_type, flags, seq, body


class _FakeWsSock:
    """假 TLS socket：握手阶段按客户端 Sec-WebSocket-Key 算出正确 Accept 回指定状态行，随后吐预置服务端帧；
    close 记标志、sendall 全存进 self.sent 供断言。用它离线跑通「握手 + 客户端发帧 + 读服务端响应」整条。"""

    def __init__(self, server_frames=(), status="101 Switching Protocols", extra_head=b"", force_accept=None):
        self.sent = bytearray()
        self._frames = b"".join(server_frames)
        self._status = status
        self._extra = extra_head
        self._force_accept = force_accept
        self._out = bytearray()
        self._shook = False
        self.closed = False

    def settimeout(self, t):
        pass

    def close(self):
        self.closed = True

    def sendall(self, data):
        self.sent += data

    def recv(self, n):
        if not self._shook:
            self._shook = True
            self._out += self._handshake()
            self._out += self._frames
        chunk = bytes(self._out[:n])
        del self._out[:n]
        return chunk

    def _handshake(self):
        text = bytes(self.sent).decode("latin-1", "replace")
        key = ""
        for ln in text.split("\r\n"):
            if ln.lower().startswith("sec-websocket-key:"):
                key = ln.split(":", 1)[1].strip()
        if self._force_accept is not None:
            accept = self._force_accept
        else:
            accept = base64.b64encode(hashlib.sha1((key + volcvoice._WS_GUID).encode("ascii")).digest()).decode("ascii")
        head = ("HTTP/1.1 %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n"
                % (self._status, accept))
        return head.encode("latin-1") + self._extra + b"\r\n"


class _WsPatch:
    """混入：把 volcvoice 用到的 socket.create_connection / _ssl_context（随包证书库）换成回预置假 socket。"""

    def _install_ws(self, fake):
        self.fake = fake
        self._orig_cc = volcvoice.socket.create_connection
        self._orig_ctx = volcvoice._ssl_context
        volcvoice.socket.create_connection = lambda addr, timeout=None: fake

        class _Ctx:
            def wrap_socket(self, raw, server_hostname=None):
                return fake

        volcvoice._ssl_context = lambda: _Ctx()

    def tearDown(self):
        if getattr(self, "_orig_cc", None) is not None:
            volcvoice.socket.create_connection = self._orig_cc
        if getattr(self, "_orig_ctx", None) is not None:
            volcvoice._ssl_context = self._orig_ctx


class TestVolcAsrProtocol(unittest.TestCase):
    """火山 ASR 自有二进制分帧 + RFC6455 掩码的纯函数编解码——不联网、逐字节对拍。"""

    def test_frame_header_bytes(self):
        h = volcvoice._asr_frame_header(volcvoice._MT_CLIENT_FULL, volcvoice._FLAG_POS_SEQ)
        self.assertEqual(h, bytes([0x11, 0x11, 0x11, 0x00]))  # 版本1|头长1 / 类型1|flags1 / JSON1|gzip1 / 保留0

    def test_wav_meta_reads_header(self):
        self.assertEqual(volcvoice._wav_meta(_wav_bytes(rate=8000, bits=16, ch=2)),
                         {"rate": 8000, "bits": 16, "channel": 2})

    def test_wav_meta_defaults_on_garbage(self):
        self.assertEqual(volcvoice._wav_meta(b"not a wav at all"), {"rate": 16000, "bits": 16, "channel": 1})

    def test_full_request_encoding(self):
        mt, flags, seq, body = _decode_volc_client_frame(
            volcvoice._asr_full_request(1, {"rate": 16000, "bits": 16, "channel": 1}))
        self.assertEqual(mt, volcvoice._MT_CLIENT_FULL)
        self.assertTrue(flags & 0x01, "首帧带正序列号")
        self.assertEqual(seq, 1)
        payload = json.loads(body.decode("utf-8"))
        self.assertEqual(payload["audio"]["format"], "wav")
        self.assertEqual(payload["audio"]["rate"], 16000)
        self.assertEqual(payload["request"]["model_name"], "bigmodel")
        self.assertIs(payload["request"]["enable_nonstream"], False)

    def test_audio_request_last_negates_seq(self):
        mt, flags, seq, body = _decode_volc_client_frame(volcvoice._asr_audio_request(3, b"XY", is_last=True))
        self.assertEqual(mt, volcvoice._MT_CLIENT_AUDIO)
        self.assertEqual(flags, volcvoice._FLAG_NEG_WITH_SEQ)
        self.assertEqual(seq, -3, "末帧序列号取负表示结束")
        self.assertEqual(body, b"XY")
        mt2, flags2, seq2, _ = _decode_volc_client_frame(volcvoice._asr_audio_request(2, b"AB", is_last=False))
        self.assertEqual(flags2, volcvoice._FLAG_POS_SEQ)
        self.assertEqual(seq2, 2)

    def test_parse_server_full_and_error(self):
        code, is_last, obj = volcvoice._asr_parse_frame(_volc_server_full({"result": {"text": "你好"}}, is_last=True))
        self.assertEqual(code, 0)
        self.assertTrue(is_last)
        self.assertEqual(volcvoice._extract_asr_text(obj), "你好")
        code2, _, _ = volcvoice._asr_parse_frame(_volc_server_error(45000151, {"message": "quota"}))
        self.assertEqual(code2, 45000151)

    def test_ws_send_masks_and_roundtrips(self):
        # _ws_send 出的客户端帧必须掩码（FIN|binary=0x82、掩码位置1）；解掩码后应还原同一负载。
        sink = _FakeWsSock()
        volcvoice._ws_send(sink, b"hello-owl", opcode=0x2)
        self.assertEqual(sink.sent[0], 0x82)
        self.assertTrue(sink.sent[1] & 0x80, "客户端帧必须置掩码位")
        self.assertEqual(_client_ws_binary_payloads(b"\r\n\r\n" + bytes(sink.sent)), [b"hello-owl"])

    def test_asr_ws_headers_single_and_compound(self):
        h1 = volcvoice._asr_ws_headers("K")
        self.assertEqual(h1["X-Api-Key"], "K")
        self.assertEqual(h1["X-Api-Resource-Id"], "volc.seedasr.sauc.duration")
        self.assertEqual(h1["X-Api-Sequence"], "-1")
        self.assertIn("X-Api-Connect-Id", h1)
        h2 = volcvoice._asr_ws_headers("AK:SK")
        self.assertEqual(h2["X-Api-App-Id"], "AK")
        self.assertEqual(h2["X-Api-Access-Key"], "SK")
        self.assertNotIn("X-Api-Key", h2)


class TestVolcAsrSegments(unittest.TestCase):
    """segments_from_asr_result 纯提取：从火山 ASR 响应里取逐句时间轴（result.utterances[].{start_time,end_time,text}，毫秒），
    只输出【带真实时间】的句子——绝不编造时间（拿不到 start/end 或文字为空的句子跳过；非 dict / 无 utterances 一律回 []）。"""

    def test_extracts_ms_timing_from_utterances(self):
        obj = {"result": {"text": "你好世界", "utterances": [
            {"text": "你好", "start_time": 0, "end_time": 1500},
            {"text": "世界", "start_time": 1500, "end_time": 3200},
        ]}}
        self.assertEqual(volcvoice.segments_from_asr_result(obj), [
            {"start": 0, "end": 1500, "text": "你好"},
            {"start": 1500, "end": 3200, "text": "世界"},
        ])

    def test_falls_back_to_start_end_keys(self):
        # 万一某版本用 start/end 而非 start_time/end_time，也认（优先 *_time，其次裸 start/end）
        obj = {"result": {"utterances": [{"text": "一句", "start": 200, "end": 900}]}}
        self.assertEqual(volcvoice.segments_from_asr_result(obj), [{"start": 200, "end": 900, "text": "一句"}])

    def test_defensive_returns_empty(self):
        self.assertEqual(volcvoice.segments_from_asr_result(None), [])
        self.assertEqual(volcvoice.segments_from_asr_result({}), [])
        self.assertEqual(volcvoice.segments_from_asr_result({"result": "整段字符串"}), [])
        # 只有整段 text、没有 utterances → 没有逐句时间，回 []（下游据此如实回退整段文字）
        self.assertEqual(volcvoice.segments_from_asr_result({"result": {"text": "整段没有逐句"}}), [])

    def test_skips_untimed_or_empty_never_fabricates(self):
        obj = {"result": {"utterances": [
            {"text": "有时间", "start_time": 100, "end_time": 900},
            {"text": "没时间"},                                   # 无时间：跳过，绝不补 0
            {"text": "   ", "start_time": 900, "end_time": 1000},  # 空文字：跳过
            {"start_time": 1000, "end_time": 1200},               # 无文字：跳过
            {"text": "倒挂", "start_time": 2000, "end_time": 1000},  # end<start：跳过
        ]}}
        self.assertEqual(volcvoice.segments_from_asr_result(obj), [{"start": 100, "end": 900, "text": "有时间"}])


class TestVolcAsr(_WsPatch, unittest.TestCase):
    """recognize() 端到端（离线假 socket）：真跑 WSS 握手 + 真发火山二进制帧 + 真解服务端响应帧。"""

    def _b64(self, data=b"WAVDATA"):
        return base64.b64encode(data).decode("ascii")

    def test_happy_roundtrip_returns_text(self):
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({}, is_last=False)),                                # 首个 ack（无文字）
            _ws_server_wrap(_volc_server_full({"result": {"text": "你好世界"}}, is_last=True)),   # 末帧携结果
        ])
        self._install_ws(fake)
        txt = volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"WAVDATA"))
        self.assertEqual(txt, "你好世界")
        # 握手：打官方 plan WebSocket 端点、带鉴权头
        head = bytes(fake.sent).split(b"\r\n\r\n", 1)[0].decode("latin-1")
        self.assertIn("GET /api/v3/plan/sauc/bigmodel_nostream HTTP/1.1", head)
        self.assertIn("Host: openspeech.bytedance.com", head)
        self.assertIn("Upgrade: websocket", head)
        low = head.lower()
        self.assertIn("x-api-key: k", low)
        self.assertIn("x-api-resource-id: volc.seedasr.sauc.duration", low)
        self.assertIn("x-api-sequence: -1", low)
        # 客户端帧：首帧 CLIENT_FULL(seq=1)，随后 CLIENT_AUDIO 末段负序列号、原音频一字不丢
        payloads = _client_ws_binary_payloads(fake.sent)
        self.assertGreaterEqual(len(payloads), 2)
        mt0, _, seq0, _ = _decode_volc_client_frame(payloads[0])
        self.assertEqual(mt0, volcvoice._MT_CLIENT_FULL)
        self.assertEqual(seq0, 1)
        mt1, fl1, seq1, body1 = _decode_volc_client_frame(payloads[1])
        self.assertEqual(mt1, volcvoice._MT_CLIENT_AUDIO)
        self.assertEqual(fl1, volcvoice._FLAG_NEG_WITH_SEQ)
        self.assertLess(seq1, 0)
        self.assertEqual(body1, b"WAVDATA")

    def test_utterances_concatenated(self):
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({"result": {"utterances": [{"text": "你好"}, {"text": "世界"}]}}, is_last=True)),
        ])
        self._install_ws(fake)
        self.assertEqual(volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W")), "你好世界")

    def test_recognize_with_timing_returns_text_and_segments(self):
        # 智能字幕专用：除整段文字外再返回逐句时间轴（火山 show_utterances 带 start_time/end_time 毫秒）。
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({"result": {"text": "你好世界", "utterances": [
                {"text": "你好", "start_time": 0, "end_time": 1500},
                {"text": "世界", "start_time": 1500, "end_time": 3200},
            ]}}, is_last=True)),
        ])
        self._install_ws(fake)
        text, segs = volcvoice.recognize_with_timing(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertEqual(text, "你好世界")
        self.assertEqual(segs, [
            {"start": 0, "end": 1500, "text": "你好"},
            {"start": 1500, "end": 3200, "text": "世界"},
        ])

    def test_recognize_still_returns_plain_str(self):
        # 合同不变：recognize() 只回 str（cmd_asr 文本口继续用它，绝不因加时间轴改了签名）。
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({"result": {"text": "只要文字", "utterances": [
                {"text": "只要文字", "start_time": 0, "end_time": 1200}]}}, is_last=True)),
        ])
        self._install_ws(fake)
        out = volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertIsInstance(out, str)
        self.assertEqual(out, "只要文字")

    def test_recognize_with_timing_no_utterances_empty_segments(self):
        # 火山只给整段 text、没有 utterances：文字照给、segments 空（下游据此如实回退整段文字，绝不编造时间）。
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({"result": {"text": "整段没有逐句"}}, is_last=True)),
        ])
        self._install_ws(fake)
        text, segs = volcvoice.recognize_with_timing(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertEqual(text, "整段没有逐句")
        self.assertEqual(segs, [])

    def test_final_frame_without_text_returns_empty_not_error(self):
        # 用户 2026-07-08「关闭麦克风后没必要弹窗提醒失败」：停录的尾段多是静音/换气，
        # 火山正常收尾（读到 is_last、code 全 0）但整段没有可转写语音——这是合法的「空结果」而非失败。
        # 必须回空串（后端据此 200 回 {text:''}、前端当没听清不弹窗），绝不再抛「没有返回文字」当错误。
        fake = _FakeWsSock(server_frames=[
            _ws_server_wrap(_volc_server_full({}, is_last=False)),   # 首个 ack（无文字）
            _ws_server_wrap(_volc_server_full({}, is_last=True)),    # 末帧正常收尾、但整段没有识别文字（静音尾段）
        ])
        self._install_ws(fake)
        txt = volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertEqual(txt, "", "正常收尾但没识别出文字＝合法空结果，回空串不当错误（否则关麦克风会弹失败窗）")

    def test_data_url_prefix_stripped(self):
        fake = _FakeWsSock(server_frames=[_ws_server_wrap(_volc_server_full({"result": {"text": "ok"}}, is_last=True))])
        self._install_ws(fake)
        raw = "data:audio/wav;base64," + base64.b64encode(b"RAW!").decode("ascii")
        volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", raw)
        audio = b"".join(_decode_volc_client_frame(p)[3] for p in _client_ws_binary_payloads(fake.sent)
                         if _decode_volc_client_frame(p)[0] == volcvoice._MT_CLIENT_AUDIO)
        self.assertEqual(audio, b"RAW!", "data: 前缀剥掉、只送原始音频")

    def test_server_error_frame_raises_with_code(self):
        fake = _FakeWsSock(server_frames=[_ws_server_wrap(_volc_server_error(45000151, {"message": "quota exceeded"}))])
        self._install_ws(fake)
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertIn("45000151", str(cm.exception))

    def test_handshake_401_raises_with_hint(self):
        fake = _FakeWsSock(status="401 Unauthorized", extra_head=b"X-Tt-Logid: 20260708ABCDEF\r\n")
        self._install_ws(fake)
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        msg = str(cm.exception)
        self.assertIn("401", msg)
        self.assertIn("Agent Plan", msg, "401 提示要点明：同一把方舟专属 API Key 本就能识别")

    def test_handshake_bad_accept_raises(self):
        fake = _FakeWsSock(force_accept="WRONGACCEPT=",
                           server_frames=[_ws_server_wrap(_volc_server_full({"result": {"text": "x"}}, is_last=True))])
        self._install_ws(fake)
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", self._b64(b"W"))
        self.assertIn("握手", str(cm.exception))

    def test_compound_key_uses_appid_accesskey_in_handshake(self):
        fake = _FakeWsSock(server_frames=[_ws_server_wrap(_volc_server_full({"result": {"text": "x"}}, is_last=True))])
        self._install_ws(fake)
        volcvoice.recognize("https://openspeech.bytedance.com", "AK:SK", "doubao-seed-asr-2.0", self._b64(b"W"))
        head = bytes(fake.sent).split(b"\r\n\r\n", 1)[0].decode("latin-1").lower()
        self.assertIn("x-api-app-id: ak", head)
        self.assertIn("x-api-access-key: sk", head)
        self.assertNotIn("x-api-key:", head)

    def test_empty_audio_raises_without_network(self):
        # 空音频在联网前就拒——没装假 socket 也绝不该联网（真联网了这里会异常/超时，恰证没联网）。
        with self.assertRaises(RuntimeError):
            volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", "")

    def test_bad_base64_raises_without_network(self):
        with self.assertRaises(RuntimeError) as cm:
            volcvoice.recognize(_ARK, "K", "doubao-seed-asr-2.0", "12345")  # 5 个字符，非 4 的倍数→必抛
        # 2026-08-15 报错人话化：不再说「不是有效的 base64」（用户不懂），改说重新录一段
        self.assertIn("重新录一段", str(cm.exception))


class TestVolcListVoices(unittest.TestCase):
    def test_default_present_and_returns_copy(self):
        vs = volcvoice.list_voices()  # 不带模型→兜底 1.0 组
        ids = [v["id"] for v in vs]
        self.assertIn("zh_female_shuangkuaisisi_moon_bigtts", ids)
        self.assertTrue(vs[0].get("default"), "首项＝不传音色时的兜底，必须标 default")
        vs[0]["id"] = "hacked"  # 改副本不脏内置常量
        self.assertEqual(volcvoice.VOLC_VOICES[0]["id"], "zh_female_shuangkuaisisi_moon_bigtts")

    def test_voices_grouped_by_model_version(self):
        # 用户 2026-07-08：下拉按模型版本只列同版本音色，2.0 账号绝不误列 1.0 音色（选了会 403）。
        ids20 = [v["id"] for v in volcvoice.list_voices("doubao-seed-tts-2.0")]
        self.assertIn("zh_female_vv_uranus_bigtts", ids20)
        self.assertTrue(all(("uranus" in i or i.startswith("saturn_")) for i in ids20), "2.0 模型只列 2.0(uranus/saturn) 音色")
        ids10 = [v["id"] for v in volcvoice.list_voices("doubao-seed-tts-1.0")]
        self.assertIn("zh_female_shuangkuaisisi_moon_bigtts", ids10)
        self.assertTrue(all(("moon" in i or "mars" in i) for i in ids10), "1.0 模型只列 1.0(moon/mars) 音色")
        # 每组首项都标 default（不指定音色时该版本的兜底）。
        self.assertTrue(volcvoice.list_voices("doubao-seed-tts-2.0")[0].get("default"))
        self.assertTrue(volcvoice.list_voices("doubao-seed-tts-1.0")[0].get("default"))


class TestTtsDispatchVolc(unittest.TestCase):
    """接线零回归：tts.generate_speech / list_speech_voices 遇火山地址改走 volcvoice；非火山不进。"""

    def setUp(self):
        self._orig_bo = volcvoice.build_opener

    def tearDown(self):
        volcvoice.build_opener = self._orig_bo

    def test_generate_speech_routes_volc_to_openspeech(self):
        op = _Opener(lambda op, url, h, b: _Resp(lines=_ndjson([b"ZZ"])))
        volcvoice.build_opener = lambda url: op
        out = tts.generate_speech(_ARK, "K", "doubao-seed-tts-2.0", "你好")
        self.assertEqual(base64.b64decode(out["b64"]), b"ZZ")
        self.assertTrue(op.calls[0]["url"].startswith("https://openspeech.bytedance.com"))

    def test_list_speech_voices_volc_source(self):
        out = tts.list_speech_voices(_ARK, "K", "doubao-seed-tts-2.0")
        self.assertEqual(out["source"], "volc")
        ids = [v["id"] for v in out["voices"]]
        self.assertIn("zh_female_vv_uranus_bigtts", ids)  # 2.0 模型→列 2.0(uranus) 音色
        self.assertNotIn("zh_female_shuangkuaisisi_moon_bigtts", ids)  # 绝不把 1.0 音色列给 2.0 账号


class TestCliAsr(unittest.TestCase):
    """引擎 CLI `asr` 子命令：火山地址+录音→result.text；非火山/缺配置/缺录音/识别失败一律 error（后端退回本机免费识别）。"""

    def setUp(self):
        self._orig = volcvoice.recognize

    def tearDown(self):
        volcvoice.recognize = self._orig

    def _run(self, req):
        buf = io.StringIO()
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
        try:
            with contextlib.redirect_stdout(buf):
                cli.cmd_asr(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]

    def _cfg(self):
        return {"baseURL": _ARK, "apiKey": "K", "model": "doubao-seed-asr-2.0"}

    def test_happy_emits_text_then_done(self):
        volcvoice.recognize = lambda *a, **k: "你好世界"
        events = self._run({"asrGen": self._cfg(), "audioB64": "QUJD"})
        res = [e for e in events if e.get("type") == "result"]
        self.assertTrue(res)
        self.assertEqual(res[0]["data"]["text"], "你好世界")
        self.assertEqual(events[-1]["type"], "done")

    def test_empty_recognition_emits_result_not_error(self):
        # 用户 2026-07-08「关麦克风别弹失败窗」的引擎→后端契约：静音尾段 recognize 回空串，
        # cmd_asr 必须发 result(text:'')而非 error——后端据此 200 回 {text:''}、前端当没听清不弹窗。
        # 若哪天有人把空串又改回抛错/发 error，本例当场变红。
        volcvoice.recognize = lambda *a, **k: ""
        events = self._run({"asrGen": self._cfg(), "audioB64": "QUJD"})
        self.assertFalse(any(e.get("type") == "error" for e in events), "空结果绝不发 error，否则关麦克风会弹失败窗")
        res = [e for e in events if e.get("type") == "result"]
        self.assertTrue(res, "空结果也要发 result 事件（text 为空串）")
        self.assertEqual(res[0]["data"]["text"], "")
        self.assertEqual(events[-1]["type"], "done")

    def test_non_volc_returns_error(self):
        # 安全红线（钉成攻击样本）：非火山地址必须在**调 recognize（唯一联网点）之前**就被挡下——
        # 麦克风录音绝不外泄到别家端点。用「一被调用就记一笔」的探针证明 recognize 根本没被走到；
        # 若日后有人把 is_volces 门禁挪到 recognize 之后（录音就会先被发出去），called 非空、本例当场变红。
        called = []
        volcvoice.recognize = lambda *a, **k: (called.append((a, k)), "不该被调用")[1]
        events = self._run({"asrGen": {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "x"}, "audioB64": "QUJD"})
        self.assertEqual(events[0]["type"], "error")
        self.assertFalse(any(e.get("type") == "result" for e in events))
        self.assertFalse(called, "非火山地址绝不能走到 recognize，否则麦克风录音会被发去别家端点")
        self.assertIn("还没接入", events[0]["error"])

    def test_missing_config_error(self):
        events = self._run({"audioB64": "QUJD"})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_missing_audio_error(self):
        events = self._run({"asrGen": self._cfg()})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_recognize_failure_reports_error_not_crash(self):
        def _boom(*a, **k):
            raise RuntimeError("火山语音识别 401：app key not found")

        volcvoice.recognize = _boom
        events = self._run({"asrGen": self._cfg(), "audioB64": "QUJD"})
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs, "识别抛错必须转成 error 事件、绝不崩（后端据此退回本机免费识别）")
        self.assertIn("401", errs[0]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_bad_json_error(self):
        events = self._run("{not json")
        self.assertTrue(any(e.get("type") == "error" for e in events))


class TestCrossProviderVoiceRemap(unittest.TestCase):
    """T173（用户 2026-09-05 真机病根）：火山账号收到 MiniMax 的 female-tianmei——
    volcvoice.generate_speech 会把它原样当 speaker 发出去，_tts_resource 认不出版本后缀 → 资源对不上 → 403/55000000，
    用户只看到「没出声」。修法＝按语义换成本家音色并**在回执里明说**；
    但**认不出的 ID 一律原样透传**（自定义/克隆音色的逃生口绝不收窄·volcvoice.py 模块头明写）。"""

    VOLC = {"baseURL": "https://openspeech.bytedance.com", "model": "doubao-seed-tts-2.0"}
    VOLC10 = {"baseURL": "https://openspeech.bytedance.com", "model": "doubao-tts-1.0"}

    def setUp(self):
        from owlagent_engine import tools
        self.tools = tools
        self._old = tools._SPEECH_GEN
        self.addCleanup(lambda: tools.set_speech_gen(self._old))

    def _speak(self, cfg, voice_id):
        """真跑 tool_make_speech（桩掉合成本身），返回 (实际发出去的 voice_id, 回执文案)。"""
        from owlagent_engine import tools, tts as tts_mod
        seen = {}

        def _fake_gen(base, key, model, text, voice_id="", speed=1.0, fmt="mp3", **kw):
            seen["voice"] = voice_id
            return {"b64": base64.b64encode(b"MP3").decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}

        tools.set_speech_gen(cfg)
        old = tts_mod.generate_speech
        tts_mod.generate_speech = _fake_gen
        try:
            out = tools.tool_make_speech({"text": "你好", "voice_id": voice_id})
        finally:
            tts_mod.generate_speech = old
        return seen.get("voice"), (out.get("text") if isinstance(out, dict) else str(out))

    def test_minimax_voice_on_volc_is_remapped_to_volc_voice(self):
        vid, text = self._speak(self.VOLC, "female-tianmei")
        self.assertTrue(vid.startswith("zh_female_"), f"必须换成火山的女声，实际 {vid}")
        self.assertIn("换成", text, "换了音色要在回执里明说，绝不闷声替人做主")

    def test_custom_cloned_voice_passes_through(self):
        vid, text = self._speak(self.VOLC, "S_abc123")
        self.assertEqual(vid, "S_abc123", "S_ 开头＝火山自建复刻音色，必须原样透传")
        self.assertNotIn("换成", text)

    def test_own_voice_untouched(self):
        vid, text = self._speak(self.VOLC10, "zh_male_wennuanahu_moon_bigtts")
        self.assertEqual(vid, "zh_male_wennuanahu_moon_bigtts", "本家音色原样，一个字都不许动")
        self.assertNotIn("换成", text)

    def test_unknown_id_passes_through(self):
        vid, text = self._speak(self.VOLC, "my-private-voice-999")
        self.assertEqual(vid, "my-private-voice-999", "谁都不认识的 ID＝逃生口，原样透传")
        self.assertNotIn("换成", text)

    def test_empty_voice_uses_provider_default(self):
        vid, text = self._speak(self.VOLC, "")
        self.assertEqual(vid, "", "没选音色就交给服务商默认，绝不硬塞")
        self.assertNotIn("换成", text)

    def test_cfg_voice_id_is_used_when_args_empty(self):
        cfg = dict(self.VOLC, voiceId="zh_female_cancan_uranus_bigtts")
        vid, text = self._speak(cfg, "")
        self.assertEqual(vid, "zh_female_cancan_uranus_bigtts")
        self.assertNotIn("换成", text)

    def test_semantic_kept_when_remapping_male(self):
        vid, _ = self._speak(self.VOLC10, "male-qn-jingying")
        label = {v["id"]: v["label"] for v in volcvoice.VOLC_VOICES_10}[vid]
        self.assertIn("男", label, f"男声要换成男声，实际换成了 {label}")

    def test_voice_schema_lists_volc_ids_not_minimax(self):
        """make_speech 的 voice_id 描述按当前服务商现算：火山账号只看得到火山的真实音色 ID。"""
        from owlagent_engine import tools
        tools.set_speech_gen(self.VOLC)
        desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        self.assertIn("zh_female_vv_uranus_bigtts", desc)
        self.assertNotIn("female-tianmei", desc, "绝不把别家的 ID 摆给火山账号（那正是本条要修的病）")
        self.assertIn("原样透传", desc, "逃生口必须写在说明书里（清单外的 ID 也能填）")


if __name__ == "__main__":
    unittest.main()
