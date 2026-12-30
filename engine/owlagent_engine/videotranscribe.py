"""
videotranscribe —— 短视频链接 → **真·逐字转写**（下载无水印视频 → 提取音频 → 本地 ASR 逐字转写）。

为什么要它：网页端是「前端下载视频+作媒体附件，后端作业转写」拿到真内容；但**外部通道**（微信/企微/钉钉/飞书）
没有前端那条拦截，分享链接直接进引擎、只走 parse_video_link 拿到「标题/文案摘要」——不是逐字内容。
本模块让引擎**自己**把链接下成视频、抽音频、交本地 ASR 逐字转写，于是**所有通道**都能拿到视频真内容。

依赖（都在本机·用户本地多模态包内；缺则优雅降级、绝不报错）：
  - ffmpeg：位置与先后见 toolpaths。
  - 本地 ASR：默认 http://127.0.0.1:38081（env OWLAGENT_ASR_URL 覆盖），协议同后端 local-multimodal。
长音频按 120s 分段逐段转写再拼接（SenseVoice 吃不下太长整段）——不设上限、不阉割，跑久也要交全。
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import videodl
from . import procutil, toolpaths
from .net import close_http_error, direct_opener, is_safe_url, safe_web_opener

_SEG_SECONDS = 120  # 单段时长：长音频切成 120s 小段逐段转（与后端口径一致）
# #305：流式下载短视频直链——给"总字节数"封顶，防被诱导下载超大文件把磁盘塞满。
# 500MB 对抖音/快手短视频远远够用（绝不误拦正常视频），纯防失控（同抓网页 web_fetch 设上限那条规矩）。
_VIDEO_MAX = 500 * (1 << 20)


def _ffmpeg_bin() -> str:
    return toolpaths.ffmpeg()


def _asr_url() -> str:
    return os.environ.get("OWLAGENT_ASR_URL", "http://127.0.0.1:38081").rstrip("/")


def asr_up() -> bool:
    """ASR 服务是否在跑（短超时探活；404 也算活着——服务在、只是 / 不是有效路由）。

    本机 127.0.0.1 服务：走 net.direct_opener 强制直连——绝不能用裸 urlopen（默认 opener 会读系统/环境代理，
    残留的已关 VPN 代理会把本机探活也塞进死代理 → 误判"服务没起"，正是 DeepSeek 那类真机故障的同族）。"""
    try:
        direct_opener().open(_asr_url() + "/health", timeout=2.5)
        return True
    except urllib.error.HTTPError as e:
        close_http_error(e)
        return True  # 有 HTTP 响应即服务在
    except Exception:
        try:
            direct_opener().open(_asr_url() + "/", timeout=2.5)
            return True
        except urllib.error.HTTPError as e:
            close_http_error(e)
            return True
        except Exception:
            return False


def _asr_model_ready(folder: Path) -> bool:
    """识别模型装全了没有（与后端 asrStartable 同一判据）：只有文件夹、缺权重或词表时服务照样能起来，
    但每一段都会转写失败，用户只会看到「可稍后再试」。"""
    def filled(name):
        try:
            return (folder / name).stat().st_size > 0
        except OSError:
            return False

    return filled("tokens.txt") and (filled("model.onnx") or filled("model.int8.onnx"))


def asr_down_text() -> str:
    """转写服务起不来时的原因：没装、模型没装全、还是装了但没起来——三种情况用户要做的事不一样。"""
    text = "本地转写引擎(ASR)未运行"
    hint = toolpaths.install_hint("voice", "请打开「一键配置」安装「本地语音合成与识别」。")
    if not toolpaths.speech_python().is_file():
        return f"{text}：这台电脑没有安装语音组件。{hint}"
    if not _asr_model_ready(toolpaths.component_path("models/sense-voice")):
        return f"{text}：语音识别模型没有装全（缺模型权重或 tokens.txt）。{hint}"
    return text


_ASR_SPAWN_FAILED_AT = 0.0  # 自动拉起失败后的冷却（10 分钟内不再反复空等）

# 识别服务是全机共用的：别的用户、别的任务可能正用着。它不能挂在引擎名下——停止引擎时会按父子关系把整棵进程树收掉，
# 只换会话、换控制台不改父进程，照样会被收进去。所以经一个马上退出的中间进程去启动：中间进程一走，父子关系就断了。
_DETACH = (
    "import os, subprocess, sys\n"
    "kw = {'creationflags': 0x08000008} if os.name == 'nt' else {'start_new_session': True}\n"  # DETACHED_PROCESS | CREATE_NO_WINDOW
    "null = subprocess.DEVNULL\n"
    "subprocess.Popen(sys.argv[1:], stdin=null, stdout=null, stderr=null, **kw)\n"
)


def _spawn_detached(cmd, **kw):
    """启动一个不归引擎管的后台程序；没起来就抛 OSError。返回时中间进程已经退出。"""
    null = subprocess.DEVNULL
    mid = subprocess.Popen([cmd[0], "-I", "-S", "-c", _DETACH, *cmd], stdin=null, stdout=null, stderr=null, **procutil.hidden_kwargs(kw))
    try:
        code = mid.wait(timeout=30)
    except subprocess.TimeoutExpired:
        mid.kill()
        mid.wait()
        raise OSError("启动识别服务超时") from None
    if code:
        raise OSError("启动识别服务失败（退出码 %s）" % code)


def ensure_asr() -> bool:
    """确保本地转写引擎在跑：在跑 → True；没跑且**获后端授权**（OWLAGENT_MM_AUTOSTART=1，由 OwlAgent
    后端注入、随 {...process.env} 传给引擎子进程）且地址是本机 → 自己拉起「本地多模态」包内的 ASR
    并等到就绪（实测约 3.4 秒；实例带 ASR_IDLE_EXIT_S，空闲 30 秒自动退出省内存）。
    独立跑引擎 / 跑测试没有该环境变量 → 行为与从前完全一致（只探活、绝不拉进程）——测试确定性不破。"""
    global _ASR_SPAWN_FAILED_AT
    if asr_up():
        return True
    if os.environ.get("OWLAGENT_MM_AUTOSTART") != "1":
        return False
    from urllib.parse import urlparse
    try:
        u = urlparse(_asr_url())
        host, port = u.hostname, (u.port or 80)
    except Exception:
        return False
    if host not in ("127.0.0.1", "localhost"):
        return False  # 远程 ASR 不归引擎管进程
    if time.time() - _ASR_SPAWN_FAILED_AT < 600:
        return False
    models = toolpaths.component_path("models/sense-voice").resolve()
    py = toolpaths.speech_python()
    script = toolpaths.component_path("engines/asr_gpu_server.py").resolve()
    if not py.is_file() or not script.is_file() or not _asr_model_ready(models):
        _ASR_SPAWN_FAILED_AT = time.time()
        return False
    env = {
        **os.environ,
        # 仅改变子进程工作目录，避免中文路径触发全局模型联接。
        "ASR_MODELS_DIR": ".",
        "ASR_GPU_PORT": str(port),
        "ASR_IDLE_EXIT_S": os.environ.get("OWLAGENT_MM_IDLE_EXIT_S", "30"),
    }
    try:
        _spawn_detached([str(py), str(script)], cwd=str(models), env=env)
    except Exception:
        _ASR_SPAWN_FAILED_AT = time.time()
        return False
    deadline = time.time() + 75  # 给足冷启动余量（实测 3.4s；慢盘/杀软扫描也等得起）
    while time.time() < deadline:
        if asr_up():
            return True
        time.sleep(1.0)
    _ASR_SPAWN_FAILED_AT = time.time()
    return False


def _asr_transcribe(wav_path: str, timeout: int = 600, retries: int = 2):
    """把磁盘 WAV 交本地 ASR，解析 SSE 取最终文本（协议同后端 local-multimodal.transcribe）。
    **三态返回**：成功→文本字符串（可能是 ""，表示这段确实没人声）；瞬时/硬失败→None（绝不静默吞、交上层留痕）。
    瞬时失败（超时/连接抖动/没收到终帧/服务报 error）按 retries 次退避重试，仍不成才认输返回 None——
    绝不让一次网络抖动逃逸成异常、毁掉已下好切好的整条音频（绝不丢产出）。"""
    body = json.dumps({"audio_path": wav_path, "use_gpu": True, "num_threads": 4}).encode("utf-8")
    for attempt in range(int(retries) + 1):
        try:
            req = urllib.request.Request(
                _asr_url() + "/transcribe", data=body, headers={"Content-Type": "application/json"}
            )
            # 本机 ASR：net.direct_opener 强制直连（同 asr_up 那条·绝不用裸 urlopen 继承系统/环境代理）
            raw = direct_opener().open(req, timeout=timeout).read().decode("utf-8", "ignore")
        except Exception as e:  # noqa: BLE001 — 网络/超时抖动：退避重试，绝不抛出去毁掉整段
            close_http_error(e)
            if attempt < int(retries):
                time.sleep(1.5 * (attempt + 1))
                continue
            return None
        final = None
        for line in raw.split("\n"):
            s = line.strip()
            if not s.startswith("data:"):
                continue
            try:
                obj = json.loads(s[5:].strip())
                if obj.get("status") in ("success", "error"):
                    final = obj
            except Exception:  # noqa: BLE001
                pass
        if final is None or final.get("status") == "error":  # 没拿到终帧/服务报错 → 当瞬时失败重试
            if attempt < int(retries):
                time.sleep(1.5 * (attempt + 1))
                continue
            return None
        return final.get("text", "") or ""  # 成功：返回文本（"" 表示确实没人声，区别于失败的 None）


def _transcribe_one(path: str):
    """转一段。识别服务中途没了（崩溃、被停掉、空闲自己退了）就重新拉起来，把这一段再转一次；返回同 _asr_transcribe。"""
    text = _asr_transcribe(path)
    if text is None and ensure_asr():
        text = _asr_transcribe(path)
    return text


def _audio_seconds(ff: str, wav: str) -> float:
    try:
        p = procutil.run([ff, "-i", wav], capture_output=True, timeout=30)
        err = (p.stderr or b"").decode("utf-8", "ignore")
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", err)
        if m:
            return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    except Exception:  # noqa: BLE001
        pass
    return 0.0


def _hms(sec) -> str:
    """秒 → 「时:分:秒」/「分:秒」，给失败段留痕标明大致时间点。"""
    sec = max(0, int(sec))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    if h:
        return "%d:%02d:%02d" % (h, m, s)
    return "%d:%02d" % (m, s)


def _transcribe_segs(seg_paths):
    """逐段转写一串已切好的小段，返回 (pieces, n_real, n_fail)。
    pieces=各段产物按原序：真文本，或失败段插入的**可见留痕**（第几段/约从几分起/已跳过可重试）。
    n_real=有真内容的段数；n_fail=失败段数。某段瞬时/硬失败（_asr_transcribe 返回 None）→ 不丢、不中断、
    不抛异常：留痕一条、其余照常转——绝不因一段网络抖动毁掉整条逐字稿（绝不丢产出）。返回 "" 的段=确实没人声，跳过不留痕。"""
    pieces, n_real, n_fail = [], 0, 0
    for idx, sp in enumerate(seg_paths):
        t = _transcribe_one(sp)
        if t is None:
            n_fail += 1
            pieces.append("〔第%d段（约 %s 起、本段约%d秒）转写失败、已跳过——其余照常，可稍后单独重试这段〕"
                          % (idx + 1, _hms(idx * _SEG_SECONDS), _SEG_SECONDS))
        elif t:
            n_real += 1
            pieces.append(t)
        # t == "" → 确实没人声，跳过不留痕
    return pieces, n_real, n_fail


def transcribe_link(link: str) -> dict:
    """链接 → 真·逐字转写。返回：
    {ok:True, transcript, title, author}  或
    {ok:False, reason, title, author, error}  reason∈{no_link, resolve_failed, asr_down, download_fail, ffmpeg_fail, asr_fail, empty, exception}
    """
    r = videodl.parse_share(link)
    title = (r.get("title") or "").strip()
    author = (r.get("author") or "").strip()
    url = r.get("url")
    if not url:  # 没拿到可下载直链——区分"原文本就有链接但解析失败(删了/限区/需登录)" vs "口令分享(压根没链接)"
        had_link = bool(videodl._first_url(link))
        if had_link:  # 用户给了链接、只是解析不出来 → 别误说成"口令没带链接"
            return {"ok": False, "reason": "resolve_failed", "title": title, "author": author,
                    "error": r.get("error") or "链接没能解析（视频可能已删除/区域或登录限制/平台改版）"}
        return {"ok": False, "reason": "no_link", "title": title, "author": author,
                "error": r.get("error") or "没有可下载的视频链接"}
    if not ensure_asr():  # 本地转写引擎没运行（且没法按需自动启动）
        return {"ok": False, "reason": "asr_down", "title": title, "author": author,
                "error": asr_down_text()}
    tmp = tempfile.mkdtemp(prefix="owlagent_vt_")
    try:
        mp4 = os.path.join(tmp, "v.mp4")
        # #303：解析出的"视频直链"在下载前也先过 SSRF 安全闸——别被诱导去下载内网 / 本机地址（与抓网页同一处规矩）。
        if not is_safe_url(url):
            return {"ok": False, "reason": "download_fail", "title": title, "author": author,
                    "error": "出于安全拒绝下载非公网地址（仅允许公网视频直链）"}
        try:
            req = urllib.request.Request(url, headers={"User-Agent": videodl._UA})
            resp = safe_web_opener(url).open(req, timeout=120)
            with open(mp4, "wb") as f:
                written = 0
                while True:
                    chunk = resp.read(1 << 20)  # 1MB 一块流式写盘，大视频也不撑爆内存
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > _VIDEO_MAX:  # #305：超出下载上限就停——防被诱导下载超大文件塞满磁盘（短视频远小于此）
                        return {"ok": False, "reason": "download_fail", "title": title, "author": author,
                                "error": "视频过大（超出 %d MB 下载上限），已停止下载" % (_VIDEO_MAX >> 20)}
                    f.write(chunk)
        except Exception as e:  # noqa: BLE001
            close_http_error(e)
            return {"ok": False, "reason": "download_fail", "title": title, "author": author,
                    "error": "视频下载失败：%s" % e}
        if not os.path.getsize(mp4):
            return {"ok": False, "reason": "download_fail", "title": title, "author": author, "error": "视频下载为空"}

        ff = _ffmpeg_bin()
        wav = os.path.join(tmp, "a.wav")
        try:
            procutil.run([ff, "-y", "-i", mp4, "-ac", "1", "-ar", "16000", wav], capture_output=True, timeout=600)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "reason": "ffmpeg_fail", "title": title, "author": author,
                    "error": "音频提取失败：%s" % e}
        if not os.path.exists(wav) or not os.path.getsize(wav):
            return {"ok": False, "reason": "ffmpeg_fail", "title": title, "author": author, "error": "音频提取为空"}

        texts = []
        dur = _audio_seconds(ff, wav)
        if dur <= _SEG_SECONDS + 5:  # 短音频：整段转
            t = _transcribe_one(wav)
            if t is None:  # 转写失败（多次重试仍不成）——诚实报错，绝不当成「没人声」
                return {"ok": False, "reason": "asr_fail", "title": title, "author": author,
                        "error": "转写失败（本地引擎多次重试仍未成功，可稍后再试）"}
            if t:
                texts.append(t)
        else:  # 长音频：切 120s 小段逐段转、拼接（不设上限、跑久也要全交）
            segdir = os.path.join(tmp, "segs")
            os.makedirs(segdir, exist_ok=True)
            procutil.run(
                [ff, "-y", "-i", wav, "-f", "segment", "-segment_time", str(_SEG_SECONDS),
                 "-ac", "1", "-ar", "16000", os.path.join(segdir, "s_%04d.wav")],
                capture_output=True, timeout=900,
            )
            seg_paths = [os.path.join(segdir, name) for name in sorted(os.listdir(segdir))]
            pieces, n_real, n_fail = _transcribe_segs(seg_paths)
            texts.extend(pieces)
            if n_real == 0 and n_fail > 0:  # 没一段有真内容、却有失败段 → 诚实报转写失败，别拿一堆「失败」标记冒充逐字稿
                return {"ok": False, "reason": "asr_fail", "title": title, "author": author,
                        "error": "转写失败（本地引擎多次重试仍未成功，可稍后再试）"}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "reason": "exception", "title": title, "author": author, "error": "%s" % e}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    transcript = "".join(texts).strip()
    if not transcript:
        return {"ok": False, "reason": "empty", "title": title, "author": author,
                "error": "没转写出文字（视频里可能没有人声）"}
    return {"ok": True, "transcript": transcript, "title": title, "author": author}


def transcribe_file(path) -> tuple:
    """本机**音/视频文件** → 逐字稿。返回 (text|None, reason)，与 batchextract._extract_one 同形——
    好让「资料整理」层把文档与音视频一视同仁地抽成 markdown。

    需要 ffmpeg + 本地 ASR（转写大模型）；任一缺失或转写失败都返回 (None, 原因)、**绝不抛异常**
    （用户铁律：没装识别模型就跳过、绝不报错卡住）。长音频自动切 120s 段逐段转、拼接，跑久也要交全。
    """
    path = str(path)
    if not os.path.isfile(path):
        return None, "文件不存在"
    if not ensure_asr():  # 没探到本地转写引擎（且没法按需自动启动）→ 交回上层按「没模型、跳过」处理
        return None, asr_down_text()
    ff = _ffmpeg_bin()
    tmp = tempfile.mkdtemp(prefix="owlagent_tf_")
    try:
        wav = os.path.join(tmp, "a.wav")
        try:
            procutil.run([ff, "-y", "-i", path, "-ac", "1", "-ar", "16000", wav],
                           capture_output=True, timeout=1800)
        except Exception as e:  # noqa: BLE001
            return None, "音频提取失败：%s" % e
        if not os.path.exists(wav) or not os.path.getsize(wav):
            return None, "音频提取为空（可能不是有效的音视频文件）"
        dur = _audio_seconds(ff, wav)
        if dur <= _SEG_SECONDS + 5:  # 短音频：整段转
            t = _transcribe_one(wav)
            if t is None:
                return None, "转写失败（本地引擎多次重试仍未成功，可稍后再试）"
            t = t.strip()
            return (t, "") if t else (None, "没转写出文字（可能没有人声）")
        segdir = os.path.join(tmp, "segs")  # 长音频：切 120s 小段逐段转、拼接（不设上限）
        os.makedirs(segdir, exist_ok=True)
        procutil.run(
            [ff, "-y", "-i", wav, "-f", "segment", "-segment_time", str(_SEG_SECONDS),
             "-ac", "1", "-ar", "16000", os.path.join(segdir, "s_%04d.wav")],
            capture_output=True, timeout=3600,
        )
        seg_paths = [os.path.join(segdir, name) for name in sorted(os.listdir(segdir))]
        pieces, n_real, n_fail = _transcribe_segs(seg_paths)
        if n_real == 0 and n_fail > 0:  # 没一段有真内容、却有失败段 → 诚实报失败，别拿失败标记冒充逐字稿
            return None, "转写失败（本地引擎多次重试仍未成功，可稍后再试）"
        text = "".join(pieces).strip()
        return (text, "") if text else (None, "没转写出文字（可能没有人声）")
    except Exception as e:  # noqa: BLE001 — 任何意外都不许把整轮带崩（用户：绝不报错卡住）
        return None, "转写出错：%s" % e
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
