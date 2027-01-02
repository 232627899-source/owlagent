"""只用随包 Blender 拍摄 OwlAgent 装配的搬运车。临时目录、进度和输出均限定在当前任务。"""
import base64
import io
import os
import shutil
import struct
import subprocess
import tempfile
import threading
from pathlib import Path

from . import animation3d, media_budget, procutil, screencut, toolpaths, videoqa, wheel_rig


def _layout(args):
    output = args.get("output", "glb")
    quality = args.get("quality", "standard")
    stage = args.get("environment", "factory")
    camera = args.get("camera", "follow")
    aspect = args.get("aspect", "16:9")
    if output not in ("preview", "video"):
        raise ValueError("请选择 GLB、预览或视频。")
    if quality not in ("standard", "fine", "draft") or stage not in ("factory", "studio"):
        raise ValueError("画质可选快速预演、标准或精细，场景可选车间或影棚。")
    if camera not in ("front", "side", "follow", "rear", "overhead", "low", "underbody", "wheel", "suspension") or aspect not in ("16:9", "9:16", "1:1"):
        raise ValueError("请选择正面、侧面、跟拍、后侧、俯拍、底视、低机位、轮组或悬挂特写，画幅支持 16:9、9:16 或 1:1。")
    detail = camera in ("wheel", "suspension")
    index = args.get("wheel_index")
    if index is not None and (not detail or type(index) is not int or not 1 <= index <= 16):
        raise ValueError("轮序号仅用于轮组或悬挂特写，请从 1 开始指定原车的轮子。")
    if camera in ("underbody", "suspension"):
        stage = "studio"
    preview = output == "preview" or not animation3d._render_allowed(args)
    seconds = args.get("seconds", 4)
    if type(seconds) not in (float, int) or not 2 <= seconds <= 12:
        raise ValueError("车辆动画时长请填 2 到 12 秒。")
    sizes = {"draft":(960,540), "standard":(1280,720), "fine":(1920,1080)}
    long, short = sizes["draft" if preview else quality]
    size = {"16:9": (long, short), "9:16": (short, long), "1:1": (short, short)}[aspect]
    layout = (1 if preview else round(seconds*24), *size, quality, stage, camera)
    return (*layout, index or 0) if detail else layout


def _inspect(blob):
    """只允许通过本工具验证的车辆动画。生成器字段不能代替对文件内容的检查。"""
    import numpy as np
    from PIL import Image

    doc, payload = wheel_rig._unpack(blob,allow_meshopt=True)
    check = wheel_rig._check
    if not doc.get("animations"):
        return None
    allowed = {"KHR_materials_specular","KHR_materials_unlit","KHR_texture_transform","KHR_materials_ior",
               "KHR_materials_emissive_strength","KHR_materials_clearcoat"}
    check(not set(doc.get("extensionsUsed",[])+doc.get("extensionsRequired",[]))-allowed)
    check(doc["asset"]["generator"]=="OwlAgent industrial preview" and len(doc["buffers"])==1
          and not any(doc.get(k) for k in ("skins","extensions","cameras")))
    check(len(doc["animations"])==1 and doc["scenes"]==[{"nodes":[0]}] and doc.get("scene",0)==0)
    check(len(doc["accessors"])<=800 and len(doc["bufferViews"])<=850 and len(doc.get("materials",()))<=112)
    nodes = doc["nodes"]
    count = nodes[0]["extras"]["wheelCount"]
    check(len(nodes)<=84 and len(doc["meshes"])<=33)
    dynamic = nodes[0]["extras"].get("driveVersion")
    if dynamic:
        from . import vehicle_assembly
        limit = vehicle_assembly.validate(doc,payload)
    else:
        limit = len(doc["accessors"])
        check(count in (4,6) and len(nodes)==3+count*2 and nodes[0]["name"]=="Carrier" and len(doc["meshes"])==3)
        check(nodes[0]["children"]==[1,2,*range(3,len(nodes),2)])
        check(nodes[1]["mesh"]==0 and nodes[2]["mesh"]==1 and not any(n.get("children") for n in nodes[1:3]))
        pivots = set(range(3,len(nodes),2))
        for i in pivots:
            check(nodes[i]["children"]==[i+1] and nodes[i+1]["mesh"]==2 and not nodes[i+1].get("children"))
        animation = doc["animations"][0]
        check(len(animation["channels"])==len(animation["samplers"])==count+1)
        tracks = {(p["target"]["node"],p["target"]["path"]) for p in animation["channels"]}
        check(tracks=={(0,"translation")} | {(i,"rotation") for i in pivots})
        for channel in animation["channels"]:
            sampler = animation["samplers"][channel["sampler"]]
            times = wheel_rig._array(doc,payload,sampler["input"])
            values = wheel_rig._array(doc,payload,sampler["output"])
            cols = 3 if channel["target"]["path"]=="translation" else 4
            check(times.shape==(121,1) and np.allclose(times[:,0],np.linspace(0,4,121))
                  and values.shape==(121,cols) and values.dtype.kind=="f")
            if cols==4:
                check(np.allclose(np.linalg.norm(values,axis=1),1.,atol=1.e-5))
    total = 0
    for i in range(len(doc["accessors"])):
        a = wheel_rig._array(doc,payload,i)
        total += a.size
        check(total<=24_000_000 and np.isfinite(a).all())
    total_indices = 0
    for mesh in doc["meshes"]:
        check(0<len(mesh["primitives"])<=112)
        for part in mesh["primitives"]:
            attrs = part["attributes"]
            check(set(part)<={"attributes","indices","material"} and set(attrs)<={"POSITION","NORMAL","TEXCOORD_0"})
            check(0<=part["indices"]<limit and all(0<=which<limit for which in attrs.values()))
            if "material" in part:
                check(0<=part["material"]<len(doc["materials"]))
            pos = wheel_rig._array(doc,payload,attrs["POSITION"])
            faces = wheel_rig._array(doc,payload,part["indices"])
            total_indices += len(faces)
            check(total_indices<=10_000_000 and pos.shape[1]==3 and pos.dtype.kind=="f" and faces.dtype.kind=="u"
                  and faces.shape[1]==1 and len(faces)%3==0 and faces.max()<len(pos))
            for key,idx in attrs.items():
                a = wheel_rig._array(doc,payload,idx)
                check(a.shape==(len(pos),2 if key=="TEXCOORD_0" else 3) and a.dtype.kind=="f")
    pixels = 0
    for tex in doc.get("images",[]):
        view = doc["bufferViews"][tex["bufferView"]]
        start = view.get("byteOffset",0)
        end = start + view["byteLength"]
        check(0 <= start < end <= len(payload))
        with Image.open(io.BytesIO(payload[start:end]), formats=("PNG", "JPEG")) as im:
            pixels += im.width * im.height
            check(pixels <= 50_000_000)
            im.verify()
    return count


def prepare(blob, count, status, settings=None, seconds=None):
    from . import vehicle_assembly as assembly, drive_motion
    settings = drive_motion.options(settings or {})
    duration = 4 if seconds is None else seconds
    drive_motion._check_seconds(duration)
    try:
        with media_budget.slot("wheel-rig", min(2,media_budget.video_jobs()), status, idle_timeout=90):
            existing = _inspect(blob)
            if existing is None:
                doc,_ = wheel_rig._unpack(blob,allow_meshopt=True)
                single = (len(doc["meshes"])==1 and len(doc["meshes"][0]["primitives"])==1
                          and len(doc["buffers"])==1 and "EXT_meshopt_compression" not in doc.get("extensionsUsed",[]))
                if single and "indices" in doc["meshes"][0]["primitives"][0]:
                    try:
                        blob = wheel_rig.rebuild(blob,count,motion=settings or None,seconds=duration)
                    except assembly.AssemblyError:
                        raise
                    except ValueError:
                        # 单一材质导出的网格也可能包含可分离的原车轮组，尤其是三支点车辆。
                        blob = assembly.industrial(blob,count,settings,duration)
                else:
                    blob = assembly.industrial(blob,count,settings,duration)
                existing = _inspect(blob)
            elif settings or seconds is not None:
                doc,payload = wheel_rig._unpack(blob)
                e = doc["nodes"][0]["extras"]
                if e.get("driveVersion"):
                    if settings or seconds != e["duration"]:
                        blob = assembly.retarget(doc,payload,settings,e["duration"] if seconds is None else seconds)
                        existing = _inspect(blob)
                elif settings or duration != 4:
                    blob = assembly.upgrade(doc,payload,settings,duration)
                    existing = _inspect(blob)
    except TimeoutError as exc:
        raise ValueError("本机正在处理其他模型。暂时未取得装配名额，请稍后重试。") from exc
    except assembly.AssemblyError:
        raise
    except (ValueError, ArithmeticError, KeyError, IndexError, AttributeError, TypeError, struct.error,
            OSError, RuntimeError, MemoryError, SyntaxError, ImportError, RecursionError) as exc:
        if str(exc).startswith("压缩模型需要"):
            raise ValueError(str(exc)) from exc
        raise ValueError("无法可靠确认车轮、接地位置或运动轨迹。可使用车轮分件的工业 GLB、低矮四轮或六轮搬运车单体，或本工具装配的模型。原件未改动。") from exc
    if count and count!=existing:
        raise ValueError("现有模型轮数与要求不一致，请提供装配前的单体原件。")
    return blob,existing


def _progress_lines(process, steps, status, *, poll_interval=15., idle_limit=None, completed=0):
    """独立排空 Blender 输出，主调用线程上报进度。只按实收帧复位卡顿计时器。"""
    import queue
    import time

    events = queue.SimpleQueue()
    stalled = 300. if steps == 1 else 900.
    if idle_limit is not None:
        stalled = idle_limit

    def read_frames():
        try:
            with process.stdout as stream:
                for line in stream:
                    if line.startswith(("OWL_FRAME ", "OWL_DEVICE ", "OWL_VIEW ")):
                        events.put(line.strip())
        except (OSError, ValueError):
            pass
        finally:
            events.put(None)

    reader = threading.Thread(target=read_frames, name="owl-render-log", daemon=True)
    reader.start()
    frames = completed
    gpu = False
    last_frame = last_note = time.monotonic()
    try:
        while True:
            now = time.monotonic()
            remaining = stalled - (now - last_frame)
            if remaining <= 0:
                raise ValueError(f"本地渲染停在第 {frames} / {steps} 帧，长时间未生成新帧，已释放名额。请检查组件与显存。")
            try:
                line = events.get(timeout=min(remaining, poll_interval))
            except queue.Empty:
                if status:
                    last_note = time.monotonic()
                    elapsed = int(last_note - last_frame)
                    action = f"正在渲染第 {frames+1} / {steps} 帧" if frames < steps else "正在收尾"
                    status(f"本机已完成 {frames} 帧，{action}，本步已用 {elapsed} 秒。")
                continue
            if line is None:
                break
            if line == "OWL_VIEW BLOCKED":
                raise ValueError("该轮位被车身遮挡。请改选轮子或使用底盘视角，原件未改动。")
            if line == "OWL_VIEW FROM_BELOW":
                if status:
                    status("所选车轮藏在车身内，正在从底部检查轮胎和轮架…")
                continue
            if line.startswith("OWL_DEVICE "):
                gpu = line == "OWL_DEVICE GPU"
                continue
            fields = line.split()
            if (len(fields) < 3 or int(fields[1]) != frames+1 or frames >= steps
                    or not .05 <= float(fields[2]) < .5):
                raise ValueError("整车构图复核失败，未输出不完整的画面。")
            frames += 1
            last_frame = time.monotonic()
            if status and steps > 1 and (frames in (1, steps) or last_frame-last_note >= poll_interval
                                        or frames % max(1, steps//24) == 0):
                status(f"正在本机渲染车辆，第 {frames} / {steps} 帧。")
                last_note = last_frame
        try:
            return process.wait(timeout=30), gpu, frames
        except subprocess.TimeoutExpired as exc:
            raise ValueError("渲染进程未正常结束，已停止本次拍摄。") from exc
    finally:
        animation3d._stop(process)
        reader.join(timeout=3)


def _verified_frames(root, frames, layout):
    """校验本轮 Blender 已报告写完的连续帧。未收到完成消息的尾帧一律重绘。"""
    from PIL import Image

    try:
        for i in range(frames):
            with Image.open(root / f"{i:04}.png", formats=("PNG",)) as frame:
                if frame.size != tuple(layout[1:3]) or frame.mode != "RGB":
                    return False
                frame.verify()
        return True
    except (OSError, ValueError, SyntaxError, struct.error, Image.DecompressionBombError):
        return False


def _render(kernel, root, layout, status, *, cpu=False, completed=0, retry=None, preview_threads=0):
    steps = layout[0]
    script = Path(__file__).with_name("vehicle_scene.py")
    threads = preview_threads or media_budget.render_threads()
    if retry == "CPU":
        threads = max(1,threads//2)
    cmd = [str(kernel), "-b", "--factory-startup", "--disable-autoexec", "--offline-mode", "-t",
           str(threads), "--python-exit-code", "1", "--python", str(script.resolve()),
           "--", *map(str,layout)]
    env = procutil.public_env()
    env["OWL_VEHICLE_RESUME"] = str(completed)
    env["OWL_VEHICLE_KEEP_GPU_TEXTURES"] = "1" if completed and retry=="GPU" else "0"
    for key in ("BLENDER_USER_SCRIPTS","BLENDER_SYSTEM_SCRIPTS","PYTHONPATH","PYTHONHOME"):
        env.pop(key, None)
    env.update(BLENDER_USER_CONFIG=str(root/"config"), BLENDER_USER_EXTENSIONS=str(root/"extensions"))
    cpu = cpu or os.environ.get("OWLAGENT_RENDER_DEVICE", "").strip().lower() == "cpu"
    if cpu:
        env["OWL_VEHICLE_CPU"] = "1"
    else:
        env.pop("OWL_VEHICLE_CPU", None)
    if "ONEAPI_DEVICE_SELECTOR" not in env and "SYCL_DEVICE_FILTER" not in env and animation3d._integrated_intel_only():
        env["ONEAPI_DEVICE_SELECTOR"] = "*:cpu"
    flags = procutil.CREATE_NO_WINDOW
    if os.name == "nt":
        flags |= subprocess.BELOW_NORMAL_PRIORITY_CLASS
    env.update(OMP_NUM_THREADS=str(threads), OIDN_NUM_THREADS=str(threads))
    process = procutil.popen(cmd, cwd=str(root), env=env, stdin=subprocess.DEVNULL,
                             creationflags=flags, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, encoding="utf8", errors="replace")
    procutil.link_child(process)
    code, gpu, frames = _progress_lines(process, steps, status, completed=completed)
    # 仅恢复同一任务已经写完、校验过的连续帧。手动取消、首帧失败的 CPU 和第二次失败不重启。
    if code and code not in (-2,-9,-15,0xc000013a,-1073741510):
        if (frames > 0 and _verified_frames(root,frames,layout)) or (not frames and gpu and not cpu):
            if frames == steps:
                if status:
                    status("渲染器在收尾时退出，已核对全部画面，正在检查成片…")
                return
            if retry is None:
                origin = "GPU" if gpu and not cpu else "CPU"
                if status:
                    if not frames:
                        status("显卡未能完成首帧，正在切换到 CPU 渲染…")
                    else:
                        change = "切换到 CPU" if origin=="GPU" else f"使用 {max(1,threads//2)} 个 CPU 线程"
                        status(f"渲染中断，保留前 {frames} 帧，正在{change}续拍第 {frames+1} 帧…")
                return _render(kernel,root,layout,status,cpu=True,completed=frames,retry=origin)
    if code or frames != steps:
        raise ValueError(f"本地渲染停在第 {frames} / {steps} 帧，请检查三维动画组件、显存和磁盘空间。原件不变。")

def _encode(root, ff, layout, score, status=None):
    steps, width, height = layout[:3]
    video = root / "product.mp4"
    filters = "scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p"
    cmd = [ff, "-hide_banner", "-v", "error", "-nostdin", "-framerate", "24", "-start_number", "0",
           "-i", str(root/"%04d.png"), "-an", "-vf", filters, "-c:v", "libx264", "-crf", "15",
           "-preset", "fast", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
           "-movflags", "+faststart", str(video)]
    if not screencut._run_render(cmd, str(video), on_wait=status):
        raise ValueError("本地编码未完成，请检查音视频处理组件。")
    if score:
        from . import project_audio
        track, duration = score
        project_audio.mix(ff,track,video,[],steps/24,(0.,duration),status=status)
    result = videoqa.probe_media(videoqa._ffprobe_bin(ff), str(video))
    v = result["video"]
    if (v["width"],v["height"],v["frame_count"]) != (width,height,steps) or bool(result.get("audio")) != bool(score) or abs((v["duration_s"] or 0)-steps/24) > .002:
        raise ValueError("片长、尺寸、帧数或音轨有误，未交付不完整的视频。")
    videoqa.decode_media(ff, str(video))
    return video


def product(args, blob, count, audio_source, status):
    """在渲染名额之外准备素材和编码，避免长时间挤占其他用户的视频处理名额。"""
    layout = _layout(args)
    steps, width, height = layout[:3]
    kernel = animation3d.require_kernel("请在一键配置包安装三维动画组件，用于预览、视频和压缩模型解码。")
    ff = screencut._ffmpeg_bin()
    if steps > 1 and not videoqa.ffmpeg_tools_usable():
        raise ValueError("本机渲染视频需要一键配置包中的音视频处理组件。可先输出预览图。" if toolpaths.WINDOWS else
                         "本机渲染视频要先装音视频处理。" + toolpaths.install_hint("media", "") + "也可以先输出预览图。")
    from . import drive_motion
    settings = drive_motion.options(args)
    blob, wheels = prepare(blob, count, status, settings, args.get("seconds"))
    doc = wheel_rig._unpack(blob)[0]
    e = doc["nodes"][0]["extras"]
    if "seconds" not in args and e.get("duration"):
        layout = _layout({**args,"seconds":e["duration"]})
        steps = layout[0]
    from . import vehicle_assembly
    addon = vehicle_assembly.changes(e)
    closer = "悬挂特写" if any(n["name"].startswith("Strut_") for n in doc["nodes"]) else "轮架特写"
    detail = {"wheel": "轮组特写", "suspension": closer}.get(layout[5])
    if detail and layout[6] > wheels:
        raise ValueError(f"该车装有 {wheels} 个轮子，轮序号请选 1 到 {wheels}，或省略以自动选择。")
    if detail and layout[6]:
        detail = f"{layout[6]} 号{detail}"
    with tempfile.TemporaryDirectory(prefix="owl-drive-") as tmp:
        root = Path(tmp)
        if shutil.disk_usage(tmp).free < (steps*width*height*3+128*1024**2):
            raise ValueError("临时目录空间不足，请先释放磁盘空间，或缩短视频时长。")
        (root / "carrier.glb").write_bytes(blob)
        score = None
        if audio_source and steps>1:
            from . import project_audio
            score = project_audio.prepare_music(ff,audio_source,root,steps/24,status)
        if status:
            status("正在准备快速预演，检查构图和照明…" if steps>1 and layout[3]=="draft" else "正在准备车辆镜头，检查构图和照明…")
        with media_budget.vehicle_slot(steps == 1, status) as reserve:
            if reserve:
                _render(kernel, root, layout, status, cpu=True, preview_threads=reserve)
            else:
                _render(kernel, root, layout, status)
        if steps == 1:
            encoded = base64.b64encode((root/"0000.png").read_bytes()).decode("ascii")
            text = f"已生成{detail or '整车'}预览图。{addon}"
            if args.get("output") == "video":
                text += animation3d.ASK_FIRST
            return {"text": text, "side":{"images":[{"b64":encoded,"mime":"image/png"}]}}
        if status:
            status("正在编码并核对帧数、时长和音轨…")
        path = _encode(root, ff, layout, score, status)
        data = base64.b64encode(path.read_bytes()).decode("ascii")
        text = f"已在本机渲染{wheels}轮车辆{vehicle_assembly.receipt(doc)}动画，{width}×{height}，{steps/24:.3f} 秒，{steps} 帧。"
        if layout[3]=="draft":
            text += "快速预演用于检查运动和构图。"
        if detail:
            text += f"本镜头为{detail}，仅展示局部。"
        text += addon
        if score:
            text += "已合入配乐。"
        return {"text": text, "side":{"video":{"b64":data,"mime":"video/mp4","ext":"mp4","duration_s":steps/24}}}
