"""在独立 Blender 后台进程内运行。只读工程，写入宿主创建的临时目录。"""
import json
import runpy
import sys
from pathlib import Path

import bpy

root = Path(sys.argv[sys.argv.index("--") + 1])
job = json.loads((root / "job.json").read_text("utf-8"))
scene = bpy.context.scene
r = scene.render
r.use_compositing = False  # 禁用工程中的文件输出节点和序列编辑器
r.use_sequencer = False
if any(lib for lib in bpy.data.libraries) or any(
    i.source in {"FILE", "MOVIE", "SEQUENCE", "TILED"} and i.users and not i.packed_file
    for i in bpy.data.images
):
    raise ValueError("请先将外部素材打包进 Blender 工程")
markers = sorted((m.frame, m.name) for m in scene.timeline_markers if m.camera)
if not markers and scene.camera:
    markers = [(scene.frame_start, scene.camera.name)]
end = scene.frame_end + 1
shots = [{"start": max(scene.frame_start, start), "end": min(end, stop), "name": name[:96]}
         for (start, name), (stop, _) in zip(markers, markers[1:] + [(end, "")])
         if min(end, stop) > max(scene.frame_start, start)]
if not job:
    data = dict(fps=r.fps / r.fps_base, shots=shots, size=[r.resolution_x, r.resolution_y])
    (root / "scene.json").write_text(json.dumps(data, ensure_ascii=False), "utf-8")
else:
    detail = runpy.run_path(str(Path(__file__).with_name("industrial_finish.py")))
    if job.get("lighting") == "原景":
        scene.render.engine = "CYCLES"
    else:
        detail["glazing"]()
        runpy.run_path(str(Path(__file__).with_name("surface.py")))["refine"](scene)
    director = runpy.run_path(str(Path(__file__).with_name("cinematography.py")))["Director"](scene, job)
    cy = scene.cycles
    original = job.get("lighting") == "原景"
    detail["sampling"](scene, job["samples"], original)
    geometry = None
    if not original and job["samples"] >= 12:
        geometry = runpy.run_path(str(Path(__file__).with_name("precision.py")))["Precision"](scene)
        runpy.run_path(str(Path(__file__).with_name("surface_maps.py")))["apply"](scene, job["samples"])
    pairs = [] if original else detail["finish"](scene, job["samples"])
    cy.device = "CPU"
    if job["gpu"]:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for kind in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
            try:
                prefs.compute_device_type = kind
                prefs.refresh_devices()
                if not any(d.type == kind for d in prefs.devices):
                    continue
                for device in prefs.devices:
                    device.use = device.type == kind
                cy.device = "GPU"
                if hasattr(cy, "denoising_use_gpu"):
                    cy.denoising_use_gpu = True
                break
            except (TypeError, RuntimeError, ValueError):
                continue
    print("OwlAgent render", cy.device, cy.samples, cy.denoiser, cy.adaptive_threshold, flush=True)
    r.use_persistent_data = True
    r.use_border = False
    r.use_multiview = False
    r.film_transparent = False
    r.resolution_percentage = 100
    r.resolution_x, r.resolution_y = job["size"]
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "8"
    r.image_settings.compression = 15
    cache = runpy.run_path(str(Path(__file__).with_name("frame_store.py")))["Frames"](
        root, bpy.data.filepath, job, bpy.app.version_string)
    for n, frame in enumerate(job["frames"]):
        dst = root / ("take_%05d.png" % n)
        if not scene.frame_start <= frame <= scene.frame_end:
            raise ValueError("动画帧超出时间线")
        director.prepare(n)
        scene.frame_set(frame)
        if not scene.camera or scene.camera.hide_render:
            raise ValueError("动画缺少有效相机")
        detail["reflect"](scene, pairs)
        director.move(n)
        if geometry and director.notes:
            report = geometry.update()
            if geometry.skins:
                director.notes[-1].setdefault("接触检查", []).append(dict(帧=frame, **report))
        if cache.valid(dst):
            print("OwlAgent reused", n, frame, flush=True)
            continue
        stage = root / ("part_%05d.png" % n)
        r.filepath = str(stage)
        if "FINISHED" not in bpy.ops.render.render(write_still=True, scene=scene.name) or not stage.is_file():
            raise RuntimeError("渲染失败")
        cache.finish(stage, dst)
        print("OwlAgent frame", n, frame, scene.camera.name, flush=True)
    (root / "optics.json").write_text(json.dumps(director.notes, ensure_ascii=False), "utf-8")
