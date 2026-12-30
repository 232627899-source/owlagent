"""
本地语音识别服务：sherpa-onnx + SenseVoice 模型，Windows / macOS / Linux 共用。
任意 CPU 都能跑；有 NVIDIA 显卡、且装的是带 CUDA 的 sherpa-onnx 时用显卡。
"""

import os
import sys
import time
import wave
import struct
from pathlib import Path
from typing import Optional
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
import json
import math

# 后端拉起本服务时丢弃输出，Windows 上编码跟着系统代码页走：打印一个它没有的字就会抛异常，
# 而那句打印可能正在加载模型的半路上，结果是模型加载失败、日志里还看不到原因。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

app = FastAPI(title="ASR GPU Server")

# 全局模型实例
recognizer = None
current_device = "cpu"
current_num_threads = 4
model_loaded = False

# ---------------------------------------------------------------------------
# 空闲自动退出（可选·省内存）：环境变量 ASR_IDLE_EXIT_S>0 才生效。
#   - 由 OwlAgent「任务来了自动拉起」的实例带 ASR_IDLE_EXIT_S=30：任务结束 30 秒没新活就自己退出，释放内存。
#   - 用户手动「一键启动」的常驻实例不带该变量 → 永不自退，行为与从前完全一致。
# 只有「真干活」（/transcribe 全程、/load）才算在用；/health、/status 的探活 ping 不续命。
# 干活中绝不退出（inflight 计数守着），流式转写生成器跑完才记「用完」。
# ---------------------------------------------------------------------------
import threading
IDLE_EXIT_S = float(os.environ.get("ASR_IDLE_EXIT_S", "0") or 0)
_work_lock = threading.Lock()
# 识别器在多个 HTTP 请求间共享。只锁原生调用，SSE 等待读取期间不占用锁。
_inference_lock = threading.Lock()
try:
    _available = int(os.environ.get("OWLAGENT_ASR_CPUS", "")) or 1
except ValueError:
    _available = os.cpu_count() or 1
_thread_limit = min(4, max(1, _available // 3))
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
    """IDLE_EXIT_S>0 时启动守望线程：空闲够久且没有在途请求 → 整进程退出（按需实例的正常谢幕，非异常）。"""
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
                print(f"[ASR-GPU] 空闲 {idle:.0f}s（阈值 {IDLE_EXIT_S:.0f}s），按需实例自动退出", flush=True)
                os._exit(0)

    threading.Thread(target=_watch, daemon=True, name="idle-exit-watcher").start()
    print(f"[ASR-GPU] 空闲自动退出已开启：不干活 {IDLE_EXIT_S:.0f}s 后自动关闭（探活不续命）", flush=True)

class TranscribeResponse(BaseModel):
    status: str
    text: Optional[str] = None
    duration_ms: Optional[int] = None
    device: Optional[str] = None
    rtf: Optional[float] = None
    error: Optional[str] = None

class StatusResponse(BaseModel):
    status: str
    model_loaded: bool
    device: str
    gpu_available: bool
    gpu_name: Optional[str] = None

class LoadRequest(BaseModel):
    use_gpu: bool = True
    gpu_device_id: int = 0

class TranscribeRequest(BaseModel):
    audio_path: str
    use_gpu: bool = True
    num_threads: int = 4
    gpu_device_id: int = 0

def _ascii_safe_dir(p: Path) -> Path:
    """sherpa-onnx 的 C++ 解码不支持中文/非ASCII 模型路径(会报 invalid unordered_map key)。
    若路径含非ASCII字符,在 ASCII 位置(C:\\Users\\Public)建 junction 指向它,返回 junction 路径。
    Windows 在文件系统层解析 junction,sherpa 拿到的始终是纯 ASCII 字符串,避开该 bug。
    这样模型仍放在中文的「本地多模态」包里(自包含),引擎照样能用。

    2026-08-14 根治悬空 junction（用户真机「转写录音为word失败」）：
    旧版卸载/换路径后,残留的 hmm-asr-model 可能**悬空**(目标已删)或**指向旧模型目录**。
    原先 `os.path.isdir(link)` 对悬空 junction 返回 False(它会 follow 链接查目标) → 不删 →
    mklink 因「已存在」失败 → 回退中文路径 → sherpa 崩溃 → 服务进程死 → 整轮转写全失败。
    修法：① 用 lexists 判断「链接本身在不在」(不管目标死活),在就先删;② 删除后重建;
    ③ 重建后**校验 junction 真指向目标**(readlink 比对),指错/建不起来都回退并打印——绝不留着错 junction。"""
    s = str(p)
    if sys.platform != "win32" or all(ord(c) < 128 for c in s):
        return p
    import subprocess
    link = os.path.join(os.environ.get("PUBLIC", r"C:\Users\Public"), "hmm-asr-model")
    try:
        # lexists:链接本身存在即真(不 follow 目标)——悬空/指错的旧 junction 也能认出来、先删掉
        if os.path.lexists(link):
            cur = ""
            try:
                cur = os.readlink(link)
            except Exception:
                cur = ""

            # 指向正确目标 → 直接复用(不删不建,省一次 IO);否则(悬空/指错)删掉重建。
            # readlink 在 Windows 上返回带 \\?\ 前缀的长路径形式,比对前必须剥掉、统一分隔符、忽略大小写。
            def _norm(x):
                x = str(x).replace("\\\\?\\", "").replace("\\", "/")
                return os.path.normpath(x).rstrip("/").lower()
            if cur and _norm(cur) == _norm(s):
                return Path(link)
            subprocess.run(["cmd", "/c", "rmdir", link], check=False, capture_output=True)
        subprocess.run(["cmd", "/c", "mklink", "/J", link, s], check=False, capture_output=True)
        # 建完校验:链接在、且指向目标(防空 junction/建失败被当成成功)
        ok = os.path.lexists(link) and os.path.isdir(link) and all(ord(c) < 128 for c in str(link))
        if ok:
            print(f"[ASR-GPU] 模型路径含中文,已改用 ASCII junction: {link}", flush=True)
            return Path(link)
        print(f"[ASR-GPU] junction 校验失败(目标 {s}),回退原路径", flush=True)
    except Exception as e:
        print(f"[ASR-GPU] junction 创建失败,回退原路径: {e}", flush=True)
    return p

def get_models_dir() -> Path:
    """获取模型目录(中文路径会自动转成 ASCII junction 供 sherpa 使用)"""
    if "ASR_MODELS_DIR" in os.environ:
        return _ascii_safe_dir(Path(os.environ["ASR_MODELS_DIR"]))

    if sys.platform == "win32":
        # 使用 Roaming AppData 目录
        app_data = Path(os.environ.get("APPDATA", ""))
        return _ascii_safe_dir(app_data / "DouyinCreatorToolkit" / "models" / "asr" / "sense-voice")
    return _ascii_safe_dir(Path.home() / ".local" / "share" / "DouyinCreatorToolkit" / "models" / "asr" / "sense-voice")

print(f"[ASR-GPU] Server Starting...", flush=True)
model_dir = get_models_dir()
print(f"[ASR-GPU] Model Dir: {model_dir}", flush=True)

if model_dir.exists():
    print(f"[ASR-GPU] Model Files: {[f.name for f in model_dir.iterdir()]}", flush=True)
else:
    print(f"[ASR-GPU] ERROR: Model directory does not exist!", flush=True)

try:
    import sherpa_onnx
    print(f"[ASR-GPU] Sherpa-ONNX imported successfully version: {sherpa_onnx.__version__}", flush=True)
except ImportError as e:
    print(f"[ASR-GPU] ERROR: Failed to import sherpa_onnx: {e}", flush=True)
except Exception as e:
    print(f"[ASR-GPU] ERROR: Unexpected error importing sherpa_onnx: {e}", flush=True)

def _windows_gpus() -> list:
    """从注册表读显卡名。新版 Windows 11 不再自带 wmic，靠它会把有显卡的机器判成没有。"""
    import winreg
    names = []
    path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path) as root:
        for i in range(winreg.QueryInfoKey(root)[0]):
            key = winreg.EnumKey(root, i)
            if key.isdecimal():
                try:
                    with winreg.OpenKey(root, key) as adapter:
                        names.append(str(winreg.QueryValueEx(adapter, "DriverDesc")[0]).strip())
                except OSError:
                    continue
    return names

def _nvidia_gpus() -> list:
    """macOS / Linux：问显卡驱动自带的 nvidia-smi。"""
    import subprocess
    for tool in ("/usr/bin/nvidia-smi", "/usr/local/bin/nvidia-smi"):
        if os.access(tool, os.X_OK):
            result = subprocess.run([tool, "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=10)
            return ["NVIDIA " + l.strip().removeprefix("NVIDIA ") for l in result.stdout.splitlines() if l.strip()] if result.returncode == 0 else []
    return []

_gpu_found = None

def detect_gpu() -> tuple:
    """检测可用的 GPU，优先返回 NVIDIA/AMD 独立显卡。显卡不会在运行中换，只查一次。"""
    global _gpu_found
    if _gpu_found is None:
        _gpu_found = (False, None, 0)
        try:
            names = _windows_gpus() if sys.platform == "win32" else _nvidia_gpus()
            if names:
                i = next((i for i, gpu in enumerate(names) if any(k in gpu.upper() for k in ("NVIDIA", "AMD", "RADEON"))), 0)
                _gpu_found = (True, names[i], i)
        except Exception as e:
            print(f"[ASR-GPU] GPU 检测失败: {e}")
    return _gpu_found

def cuda_build() -> bool:
    """装的 sherpa-onnx 带不带 CUDA。不带的版本收到 cuda 也不报错，会悄悄用 CPU，那时再说「已用显卡加速」就是假话。"""
    try:
        return any(Path(sherpa_onnx.__file__).parent.rglob("*providers_cuda*"))
    except Exception:
        return False

def stream_decode_wav(audio_path: str, chunk_duration_s: int = 30):
    """
    生成器：流式读取 WAV 文件并返回分块的浮点采样数据
    Yields: (samples, progress, is_last)
    """
    try:
        with wave.open(audio_path, 'rb') as wav:
            sample_rate = wav.getframerate()
            n_frames = wav.getnframes()
            n_channels = wav.getnchannels()
            sample_width = wav.getsampwidth()
            
            print(f"[ASR-GPU] 音频信息: sr={sample_rate}, channels={n_channels}, width={sample_width}, frames={n_frames}")
            
            if sample_width not in [2, 4]:
                raise ValueError(f"不支持的采样位深: {sample_width * 8}-bit (仅支持 16/32-bit)")

            chunk_size = int(sample_rate * chunk_duration_s)
            total_chunks = math.ceil(n_frames / chunk_size)
            
            # 格式化字符串缓存
            fmt_code = 'h' if sample_width == 2 else 'i'
            max_val = 32768.0 if sample_width == 2 else 2147483648.0
            
            processed_frames = 0
            
            while True:
                raw_data = wav.readframes(chunk_size)
                if not raw_data:
                    break
                
                n_current_frames = len(raw_data) // (sample_width * n_channels)
                processed_frames += n_current_frames
                
                # 解包
                fmt = f"<{n_current_frames * n_channels}{fmt_code}"
                samples_raw = struct.unpack(fmt, raw_data)
                
                # 转 float 并处理声道
                if n_channels == 1:
                    samples = [s / max_val for s in samples_raw]
                else:
                    # 双声道转单声道 (Average)
                    # 避免创建巨型中间列表，使用生成器表达式
                    samples = [
                        (samples_raw[i] + samples_raw[i+1]) / 2 / max_val 
                        for i in range(0, len(samples_raw), 2)
                    ]
                
                progress = processed_frames / n_frames
                yield samples, progress, False, sample_rate, int(n_frames / sample_rate * 1000)
            
            # 结束
            yield [], 1.0, True, sample_rate, int(n_frames / sample_rate * 1000)
            
    except Exception as e:
        print(f"[ASR-GPU] 流式读取失败: {e}")
        raise e

def load_model(use_gpu: bool = True, gpu_device_id: int = 0, num_threads: int = 4) -> bool:
    """加载 SenseVoice 模型"""
    global recognizer, current_device, model_loaded, current_num_threads
    
    num_threads = min(_thread_limit, max(1, num_threads))
    current_num_threads = num_threads
    
    try:
        import sherpa_onnx
        
        models_dir = get_models_dir()
        print(f"[ASR-GPU] 模型目录: {models_dir}")
        
        # 检查模型文件
        model_file = models_dir / "model.onnx"
        model_int8 = models_dir / "model.int8.onnx"
        tokens_file = models_dir / "tokens.txt"
        
        # 优先使用非量化模型 (GPU 友好)
        if model_file.exists():
            actual_model = str(model_file)
        elif model_int8.exists():
            actual_model = str(model_int8)
        else:
            print(f"[ASR-GPU] 模型文件不存在: {model_file}")
            return False
        
        if not tokens_file.exists():
            print(f"[ASR-GPU] tokens 文件不存在: {tokens_file}")
            return False
        
        # 智能选择 provider：尝试 CUDA，失败回退 CPU
        provider = "cpu"
        current_device = "CPU"
        
        if use_gpu:
            # 检查是否有 NVIDIA GPU
            gpu_available, gpu_name, _ = detect_gpu()
            if gpu_available and "nvidia" in gpu_name.lower() and cuda_build():
                print(f"[ASR-GPU] 检测到 NVIDIA GPU: {gpu_name}，尝试 CUDA 加速...")
                try:
                    # 先尝试用 CUDA 加载
                    test_recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                        model=actual_model,
                        tokens=str(tokens_file),
                        num_threads=num_threads,
                        provider="cuda",
                        language="auto",
                        use_itn=True,
                        debug=False,
                    )
                    # 成功了！
                    provider = "cuda"
                    current_device = "GPU (CUDA)"
                    print("[ASR-GPU] ✅ CUDA 加速已启用！")
                    # 直接使用这个 recognizer
                    recognizer = test_recognizer
                except Exception as e:
                    print(f"[ASR-GPU] ⚠️ CUDA 初始化失败: {e}")
                    print("[ASR-GPU] 回退到 CPU 模式")
                    provider = "cpu"
            else:
                print(f"[ASR-GPU] 没有 NVIDIA 显卡，或安装的识别库不带显卡支持（显卡: {gpu_name}），使用 CPU 模式")
        
        print(f"[ASR-GPU] 最终配置: Provider={provider}, Threads={num_threads}")
        
        start_time = time.time()
        
        # 如果还没创建 recognizer（没走 CUDA 分支或 CUDA 失败）
        if provider == "cpu":
            recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=actual_model,
                tokens=str(tokens_file),
                num_threads=num_threads,
                provider=provider,
                language="auto",
                use_itn=True,
                debug=False,
            )
        
        load_time = time.time() - start_time
        print(f"[ASR-GPU] 模型加载完成，耗时: {load_time:.2f}s")
        print(f"[ASR-GPU] 当前设备: {current_device}")
        
        model_loaded = True
        return True
        
    except Exception as e:
        print(f"[ASR-GPU] 模型加载失败: {e}")
        import traceback
        traceback.print_exc()
        current_device = "Error"
        return False

@app.get("/health")
async def health_check():
    """健康检查"""
    return {"status": "ok", "service": "asr-gpu"}

@app.get("/status")
async def get_status() -> StatusResponse:
    """获取服务状态"""
    gpu_available, gpu_name, _ = detect_gpu()
    return StatusResponse(
        status="ok",
        model_loaded=model_loaded,
        device=current_device,
        gpu_available=gpu_available,
        gpu_name=gpu_name
    )

@app.post("/load")
def load_model_endpoint(request: LoadRequest = None):
    """加载模型"""
    use_gpu = request.use_gpu if request else True
    gpu_device_id = request.gpu_device_id if request else 0

    _work_begin()  # 加载模型算真干活，续命
    try:
        with _inference_lock:
            success = load_model(use_gpu=use_gpu, gpu_device_id=gpu_device_id)
    finally:
        _work_end()
    if success:
        return {"status": "ok", "message": "模型加载成功", "device": current_device}
    else:
        raise HTTPException(status_code=500, detail="模型加载失败")

@app.post("/unload")
def unload_model():
    """卸载模型"""
    global recognizer, model_loaded
    with _inference_lock:
        recognizer = None
        model_loaded = False
    return {"status": "ok", "message": "模型已卸载"}

def transcribe_generator(request: TranscribeRequest):
    """生成器：分块转写并在每一块完成后 yield 进度"""
    global recognizer, current_device, model_loaded
    
    start_time = time.time()
    
    # 1. 确保模型已加载
    if not model_loaded:
        yield f"data: {json.dumps({'status': 'loading_model', 'progress': 0.0})}\n\n"
        with _inference_lock:
            success = model_loaded or load_model(request.use_gpu, request.gpu_device_id, request.num_threads)
        if not success:
            yield f"data: {json.dumps({'status': 'error', 'error': 'Failed to load model'})}\n\n"
            return

    # 已在途的流保留自己的模型引用，重新加载只影响新请求。
    with _inference_lock:
        model, device = recognizer, current_device
    if model is None:
        yield 'data: {"status":"error","error":"Model unloaded"}\n\n'
        return

    # 2. 检查文件
    if not os.path.exists(request.audio_path):
        yield f"data: {json.dumps({'status': 'error', 'error': 'Audio file not found'})}\n\n"
        return

    full_text = []
    
    try:
        # SenseVoice 对过长的块只输出最后一句(会漏)。用较短的块让每句都转出来。
        # 默认6秒(实测最划算)：语音和8秒一样完整、歌曲比8秒更全、又不像4秒那样把短语切碎。
        # 想最大化歌曲完整度可设 ASR_CHUNK_DURATION_S=4(更全但更碎)。
        chunk_s = int(os.environ.get("ASR_CHUNK_DURATION_S", "6"))
        print(f"[ASR-GPU] 开始流式转写: {request.audio_path} (块长 {chunk_s}s)")
        chunk_gen = stream_decode_wav(request.audio_path, chunk_duration_s=chunk_s)
        
        for samples, progress, is_last, sample_rate, duration_ms in chunk_gen:
            if is_last:
                break
                
            if not samples:
                continue

            # 每个块创建一个流 (SenseVoice 此处简化处理，理想情况应维护 context)
            with _inference_lock:
                stream = model.create_stream()
                stream.accept_waveform(sample_rate, samples)
                model.decode_stream(stream)
                chunk_text = stream.result.text
            
            if chunk_text:
                full_text.append(chunk_text)
            
            # 调整进度显示 (0.01 - 0.99)
            display_progress = min(0.99, max(0.01, progress))
            yield f"data: {json.dumps({'status': 'processing', 'progress': display_progress})}\n\n"
            
            # 手动触发 GC，以防 accumulating garbage
            # import gc; gc.collect() 

        # 4. 汇总
        final_text = "".join(full_text)
        process_duration = (time.time() - start_time) * 1000
        
        # 再次获取时长用于计算 RTF
        total_duration_ms = duration_ms # 从 stream_decode_wav 最后的 yield 获取
        
        rtf = process_duration / total_duration_ms if total_duration_ms > 0 else 0
        
        print(f"[ASR-GPU] 转写完成，RTF: {rtf:.3f}, 时长: {total_duration_ms}ms")
        
        response = {
            "status": "success",
            "text": final_text,
            "duration_ms": int(process_duration),
            "device": device,
            "rtf": round(rtf, 3),
            "progress": 1.0
        }
        yield f"data: {json.dumps(response)}\n\n"

    except Exception as e:
        print(f"[ASR-GPU] 转写过程中出错: {e}")
        import traceback
        traceback.print_exc()
        yield f"data: {json.dumps({'status': 'error', 'error': str(e)})}\n\n"


@app.post("/transcribe")
def transcribe(request: TranscribeRequest):
    # 流式转写全程算「在用」：包住生成器（begin 在第一口气之前，end 在 finally），
    # 生成器跑完才记「用完」——绝不在转写进行中被空闲守望误杀。
    # （不能用中间件计：StreamingResponse 对象一造出来中间件就算「响应完成」，而 SSE 还在吐。）
    def tracked():
        _work_begin()
        try:
            yield from transcribe_generator(request)
        finally:
            _work_end()
    return StreamingResponse(tracked(), media_type="text/event-stream")

# 配置
ASR_PORT = int(os.environ.get("ASR_GPU_PORT", "38081"))
ASR_HOST = os.environ.get("ASR_GPU_HOST", "127.0.0.1")

if __name__ == "__main__":
    print("[ASR-GPU] 启动 GPU 语音识别服务...")
    print(f"[ASR-GPU] 服务地址: http://{ASR_HOST}:{ASR_PORT}")

    # 启动时自动加载模型 (GPU 模式)
    load_model(use_gpu=True, gpu_device_id=0)

    # 模型装好后才开始计空闲（按需实例专用；常驻实例 IDLE_EXIT_S=0 此函数是空操作）
    _start_idle_watcher()

    uvicorn.run(app, host=ASR_HOST, port=ASR_PORT)
