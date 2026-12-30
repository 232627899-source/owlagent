# -*- coding: utf-8 -*-
"""本地语音合成服务（Kokoro-82M v1.1-zh · 纯 CPU · 离线）。

和「语音转文字(SenseVoice)」同一套自包含玩法：内置 Python + onnxruntime，后端按需自动拉起就跑，
复制到别的电脑也能直接用。推理走 kokoro-onnx（纯 onnxruntime），中文分词/拼音走 misaki[zh]
（pypinyin + jieba，纯 Python），夹杂的英文单词走 espeak-ng 音素化（espeakng-loader 自带 dll）——
**不需要** torch、transformers，也不需要联网。

模型来源（用户 2026-07-21「MOSS-TTS-Nano 不好用，换 GitHub 上最好用的开源免费语音合成」）：
  - hexgrad/Kokoro-82M-v1.1-zh（Apache 2.0 · 中文专版 · 103 个音色＝100 普通话 + 3 英语）
    https://github.com/hexgrad/kokoro · https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh
  - ONNX 版权重与音色包：github.com/thewh1teagle/kokoro-onnx releases (model-files-v1.1)
  - 本包 models\\kokoro\\ 下三个文件：kokoro-v1.1-zh.onnx（约 330MB）+ voices-v1.1-zh.bin（103 音色）+ config.json（词表）

接口（backend 通过 127.0.0.1:TTS_PORT 探活+代理，与旧 MOSS 服务完全一致）：
  GET  /health  → {status, service}
  GET  /status  → {status, model_loaded, voice, voices, voice_details, sample_rate, error}
  POST /speak   {text, voice?} → 直接回 audio/wav 字节
  POST /clone   → 400 如实告知（Kokoro 不支持声音克隆；旧 MOSS 克隆音色已随旧模型一并移除）

诚实边界：Kokoro 是 82M 小模型，短句合成比实时快约 3 倍（实测 RTF≈0.3），长文按句切段拼；
数字/年份由 cn2an 转中文读法；声音克隆这个模型做不到（要克隆请用「语音合成大模型」档 MiniMax）。
"""
from __future__ import annotations

import io
import logging
import os
import locale
import threading
import sys
import time
import wave
from pathlib import Path
from typing import Any, Optional

import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

logging.basicConfig(format="%(asctime)s %(levelname)s tts: %(message)s", level=logging.INFO)
log = logging.getLogger("tts")

# espeak-ng 接收 UTF-8 字节路径，在独立的 Windows 服务里让 CRT 使用相同编码。
# 避免多实例争用公共副本，也不再向公共目录写入或清除文件。
if os.name == "nt":
    locale.setlocale(locale.LC_CTYPE, ".UTF8")


def _inference_threads() -> int:
    available = getattr(os, "process_cpu_count", os.cpu_count)() or 1
    try:
        available = min(available, int(os.environ.get("OWLAGENT_TTS_CPUS", available)))
    except ValueError:
        pass
    return max(1, min(4, available - 1))


app = FastAPI(title="OwlAgent Local TTS (Kokoro-82M)")

# ---- 配置 ----
TTS_PORT = int(os.environ.get("TTS_PORT", "38086"))
TTS_HOST = os.environ.get("TTS_HOST", "127.0.0.1")
DEFAULT_VOICE = os.environ.get("TTS_VOICE", "zf_001")   # 中文女声 001（清亮标准；男声可选 zm_010）
# kokoro 单段音素上限 510；中文按 ~80 字一段喂（实测 30 字≈60 音素，80 字留足余量），段间补 0.22s 停顿。
CHUNK_CHARS = 80
PAUSE_S = 0.22

KOKORO_DIR_NAME = "kokoro"
MODEL_FILE = "kokoro-v1.1-zh.onnx"
VOICES_FILE = "voices-v1.1-zh.bin"
VOCAB_FILE = "config.json"


def _model_dir() -> Path:
    """模型目录：models\\kokoro\\（可用 TTS_MODELS_DIR 指到 models 根，兼容旧约定）。"""
    if "TTS_MODELS_DIR" in os.environ:
        return (Path(os.environ["TTS_MODELS_DIR"]) / KOKORO_DIR_NAME).resolve()
    return (Path(__file__).resolve().parent.parent / "models" / KOKORO_DIR_NAME).resolve()


# ---- 纯函数：写 WAV 字节 ----
def _waveform_to_wav_bytes(waveform: np.ndarray, sample_rate: int) -> bytes:
    audio = np.asarray(waveform, dtype=np.float32)
    if audio.ndim != 1:
        audio = audio.reshape(-1)
    if audio.shape[0] == 0:
        audio = np.zeros((1,), dtype=np.float32)
    pcm16 = np.round(np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


# ---- 纯函数：按标点切句 ----
SENTENCE_END = set(".!?。！？；;")
CLOSING_PUNCT = set("\"'”’)]}）】》」』")


def _split_sentences(text: str) -> list[str]:
    out: list[str] = []
    cur: list[str] = []
    s = str(text or "")
    i = 0
    while i < len(s):
        ch = s[i]
        cur.append(ch)
        if ch in SENTENCE_END:
            la = i + 1
            while la < len(s) and s[la] in CLOSING_PUNCT:
                cur.append(s[la])
                la += 1
            sent = "".join(cur).strip()
            if sent:
                out.append(sent)
            cur.clear()
            while la < len(s) and s[la].isspace():
                la += 1
            i = la
            continue
        i += 1
    tail = "".join(cur).strip()
    if tail:
        out.append(tail)
    return out


def _chunk_text(text: str, budget: int = CHUNK_CHARS) -> list[str]:
    """长文切成 ≤budget 字的段：先按句，再把超长的句子按逗号/硬切。绝不丢字。"""
    t = " ".join(str(text or "").split())
    if not t:
        return []
    chunks: list[str] = []
    cur = ""
    for sent in _split_sentences(t):
        while len(sent) > budget:
            # 超长句：在 budget 内找最后一个逗号类位置切，找不到就硬切
            cut = max(sent.rfind(p, 0, budget) for p in ("，", ",", "、", "：", ":", " "))
            cut = cut + 1 if cut > 0 else budget
            piece = sent[:cut].strip()
            if piece:
                if cur:
                    chunks.append(cur)
                    cur = ""
                chunks.append(piece)
            sent = sent[cut:].strip()
        if not sent:
            continue
        if cur and len(cur) + 1 + len(sent) > budget:
            chunks.append(cur)
            cur = sent
        else:
            cur = (cur + " " + sent).strip() if cur else sent
    if cur:
        chunks.append(cur)
    return chunks


# ---- 音色目录 ----
def _voice_group(voice: str) -> str:
    if voice.startswith("zf_"):
        return "中文女声"
    if voice.startswith("zm_"):
        return "中文男声"
    if voice.startswith(("af_", "bf_")):
        return "英文女声"
    if voice.startswith(("am_", "bm_")):
        return "英文男声"
    return "其它音色"


def _voice_display_name(voice: str) -> str:
    group = _voice_group(voice)
    tail = voice[3:] if len(voice) > 3 else voice
    return f"{group} {tail}"


_GROUP_ORDER = {"中文女声": 0, "中文男声": 1, "英文女声": 2, "英文男声": 3, "其它音色": 4}


class KokoroTts:
    """Kokoro-82M 最小闭环：加载模型 + 中文 G2P(misaki) + 英文回退(espeak) + 分段合成。"""

    def __init__(self, model_dir: Path) -> None:
        from kokoro_onnx import Kokoro  # 延迟 import：起服务快、坏了 /status 能如实报
        from kokoro_onnx.config import EspeakConfig
        from misaki import zh as misaki_zh

        model_path = model_dir / MODEL_FILE
        voices_path = model_dir / VOICES_FILE
        vocab_path = model_dir / VOCAB_FILE
        missing = [p.name for p in (model_path, voices_path, vocab_path) if not p.is_file()]
        if missing:
            raise FileNotFoundError(
                "本地语音模型文件缺失：" + "、".join(missing) + "（请在一键配置中安装本地语音合成与识别）"
            )

        t0 = time.time()
        espeak_cfg = None
        try:
            import espeakng_loader

            espeak_cfg = EspeakConfig(
                lib_path=espeakng_loader.get_library_path(),
                data_path=os.environ.get("ESPEAK_DATA_PATH") or espeakng_loader.get_data_path(),
            )
        except Exception as e:  # noqa: BLE001
            log.warning("espeak-ng 不可用（英文单词将跳过）：%s", e)
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = _inference_threads()
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        session = ort.InferenceSession(str(model_path), sess_options=options,
                                       providers=[os.getenv("ONNX_PROVIDER") or "CPUExecutionProvider"])
        self.kokoro = Kokoro.from_session(session, str(voices_path), espeak_config=espeak_cfg,
                                          vocab_config=str(vocab_path))
        self.sample_rate = 24000
        self.voice_names: list[str] = sorted(
            list(self.kokoro.voices.files),
            key=lambda v: (_GROUP_ORDER.get(_voice_group(v), 9), v),
        )
        # 英文回退：espeak 能用就把夹杂英文音素化，不能用就静默跳过英文段（绝不让整段中文读不成）
        en_callable = None
        try:
            self.kokoro.tokenizer.phonemize("test", "en-us")
            en_callable = lambda t: self.kokoro.tokenizer.phonemize(t, "en-us")  # noqa: E731
            self.en_ok = True
        except Exception as e:  # noqa: BLE001
            log.warning("英文音素化不可用，英文单词将跳过：%s", e)
            self.en_ok = False
        self.g2p = misaki_zh.ZHG2P(version="1.1", en_callable=en_callable)
        if not en_callable:
            # misaki 0.8.4 的 ZHG2P 在「有英文段且无 en_callable」时会引用不存在的 self.unk（上游 bug）——补上兜底
            self.g2p.unk = ""
        log.info("Kokoro 模型就绪，耗时 %.1fs，音色 %d 个，英文音素化=%s", time.time() - t0, len(self.voice_names), self.en_ok)

    def voices(self) -> list[dict[str, Any]]:
        return [
            {"voice": v, "display_name": _voice_display_name(v), "group": _voice_group(v)}
            for v in self.voice_names
        ]

    def resolve_voice(self, voice: Optional[str]) -> str:
        """请求音色存在就用，不存在（含旧 MOSS 音色名/克隆音色残留）→ 回落默认音色，绝不报错。"""
        if voice and voice in self.kokoro.voices.files:
            return voice
        if DEFAULT_VOICE in self.kokoro.voices.files:
            return DEFAULT_VOICE
        return self.voice_names[0]

    def synthesize(self, text: str, voice: Optional[str] = None) -> tuple[np.ndarray, int, str]:
        used = self.resolve_voice(voice)
        chunks = _chunk_text(text)
        if not chunks:
            raise ValueError("没有可合成的文字")
        parts: list[np.ndarray] = []
        pause = np.zeros((int(self.sample_rate * PAUSE_S),), dtype=np.float32)
        for idx, chunk in enumerate(chunks):
            phonemes, _ = self.g2p(chunk)
            phonemes = (phonemes or "").strip()
            if not phonemes:
                continue
            samples, _sr = self.kokoro.create(phonemes, voice=used, speed=1.0, is_phonemes=True)
            parts.append(np.asarray(samples, dtype=np.float32))
            if idx < len(chunks) - 1:
                parts.append(pause)
        if not parts:
            raise ValueError("这段文字没有能读出来的内容")
        return np.concatenate(parts), self.sample_rate, used


# ---- 全局单例 + 惰性加载 ----
_tts: Optional[KokoroTts] = None
_load_error: str = ""
# 分词器、音色压缩包和原生发音库由一个实例共享，推理互斥，探活不占推理锁。
_inference_lock = threading.Lock()


def ensure_tts() -> KokoroTts:
    global _tts, _load_error
    if _tts is not None:
        return _tts
    model_dir = _model_dir()
    log.info("加载 Kokoro-82M v1.1-zh，模型目录: %s", model_dir)
    try:
        _tts = KokoroTts(model_dir)
        _load_error = ""
    except Exception as e:  # noqa: BLE001
        _load_error = f"{type(e).__name__}: {e}"
        log.error("模型加载失败：%s", _load_error)
        raise
    return _tts


# ---------------------------------------------------------------------------
# 空闲自动退出（可选·省内存）：环境变量 TTS_IDLE_EXIT_S>0 才生效。
#   - 由 OwlAgent「要朗读时自动拉起」的实例带 TTS_IDLE_EXIT_S=30：不干活 30 秒就自己退出，释放内存。
#   - 用户手动「一键启动」的常驻实例不带该变量 → 永不自退，行为与从前完全一致。
# 只有 /speak 真合成才算在用；/health、/status 探活 ping 不续命；合成进行中绝不退出（inflight 计数守着）。
# ---------------------------------------------------------------------------
IDLE_EXIT_S = float(os.environ.get("TTS_IDLE_EXIT_S", "0") or 0)
_work_lock = threading.Lock()
_work_busy = 0
_work_last = time.time()


def _work_begin():
    global _work_busy, _work_last
    if IDLE_EXIT_S <= 0:
        return
    with _work_lock:
        _work_busy += 1
        _work_last = time.time()


def _work_end():
    global _work_busy, _work_last
    if IDLE_EXIT_S <= 0:
        return
    with _work_lock:
        _work_busy = max(0, _work_busy - 1)
        _work_last = time.time()


def _start_idle_watcher():
    global _work_last
    if IDLE_EXIT_S <= 0:
        return
    _work_last = time.time()

    def _watch():
        while True:
            time.sleep(2)
            with _work_lock:
                busy = _work_busy
                idle = time.time() - _work_last
            if busy == 0 and idle >= IDLE_EXIT_S:
                log.info("空闲 %.0fs（阈值 %.0fs），按需实例自动退出", idle, IDLE_EXIT_S)
                os._exit(0)

    threading.Thread(target=_watch, daemon=True, name="idle-exit-watcher").start()
    log.info("空闲自动退出已开启：不干活 %.0fs 后自动关闭（探活不续命）", IDLE_EXIT_S)


class SpeakRequest(BaseModel):
    text: str
    voice: Optional[str] = None


@app.get("/health")
async def health():
    return {"status": "ok", "service": "tts"}


@app.get("/status")
async def status():
    loaded = _tts is not None
    all_v = _tts.voices() if loaded else []
    return {
        "status": "ok",
        "model_loaded": loaded,
        "voice": DEFAULT_VOICE,
        "voices": [v["voice"] for v in all_v],
        "voice_details": all_v,
        "sample_rate": (_tts.sample_rate if loaded else None),
        "error": _load_error,
    }


@app.post("/speak")
def speak(req: SpeakRequest):
    _work_begin()
    try:
        with _inference_lock:
            return _speak(req)
    finally:
        _work_end()


def _speak(req: SpeakRequest):
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text 不能为空")
    try:
        rt = ensure_tts()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"本地语音模型未就绪：{_load_error or e}")
    t0 = time.time()
    try:
        waveform, sr, used_voice = rt.synthesize(text, voice=req.voice or DEFAULT_VOICE)
    except Exception as e:  # noqa: BLE001
        log.error("合成失败：%s", e)
        raise HTTPException(status_code=500, detail=f"合成失败：{e}")
    wav_bytes = _waveform_to_wav_bytes(waveform, sr)
    dur = len(waveform) / float(sr) if sr else 0.0
    log.info("合成完成：voice=%s 文本%d字 音频%.1fs 用时%.1fs", used_voice, len(text), dur, time.time() - t0)
    return Response(content=wav_bytes, media_type="audio/wav",
                    headers={"X-TTS-Voice": used_voice, "X-TTS-Sample-Rate": str(sr)})


class CloneRequest(BaseModel):
    audio_b64: str
    name: Optional[str] = None


@app.post("/clone")
def clone(req: CloneRequest):
    """Kokoro 不支持声音克隆（它没有「参考音频编码音色」的能力）——如实告知并指路，绝不假装克隆。
    旧 MOSS 模型的克隆音色（custom_voices.json 里的音色编码）只适配 MOSS，已随旧模型一并移除。"""
    raise HTTPException(
        status_code=400,
        detail=("本地语音合成已升级为 Kokoro 模型，它不支持声音克隆（旧 MOSS 模型的克隆音色也不能再用）。"
                "要克隆你的声音：用「语音合成大模型」档的 MiniMax 克隆（需联网）；"
                "或直接从本地 100+ 个内置音色里挑一个（中文男声/女声各 50 个）。"),
    )


if __name__ == "__main__":
    log.info("启动本地语音合成服务 http://%s:%d", TTS_HOST, TTS_PORT)
    # 先提供探活，第一次真正朗读在工作线程加载模型，避免慢机器启动被误判为离线。
    _start_idle_watcher()
    uvicorn.run(app, host=TTS_HOST, port=TTS_PORT)
