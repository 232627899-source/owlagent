"""在随包 Blender 内运行。按整车轮廓、运动轨迹与画幅自动取景。"""

import math
import os
import random
import sys
from math import cos, pi, sin
from pathlib import Path


def _wheel_nodes(objects):
    """与三维预览共用 GLB 轮位顺序。双联轮回转后轮心的前后次序可能交换。"""
    return sorted((o for o in objects if o.name.startswith("Wheel_")), key=lambda wheel: wheel.name)


def _paired_wheels(wheels):
    """成对取景只考虑同一主销上的双轮、同一叉臂上前后相邻的承载轮。"""
    pairs = {}
    for i, (pivot, center, r, axial) in enumerate(wheels):
        for j in range(i):
            pin, other, size, _ = wheels[j]
            if abs(r - size) > 0.08 * min(r, size):
                continue
            gap = math.dist(center, other) / (0.5 * (r + size))
            twin = math.dist(pin, pivot) < 0.09 * r and 0.25 < gap < 2.4
            tandem = (
                1.9 < gap < 3.35
                and math.dist(center, pivot) < 0.14 * r
                and math.dist(other, pin) < 0.14 * r
                and abs(center[2] - other[2]) < 0.17 * r
                and abs(sum((a - b) * c for a, b, c in zip(center, other, axial))) < 0.23 * r
            )
            if twin or tandem:
                pairs.setdefault(i, []).append(j)
                pairs.setdefault(j, []).append(i)
    return {i: js[0] for i, js in pairs.items() if len(js) == 1 and len(pairs[js[0]]) == 1}


def _pair_lens(frames, setback, tan_x, tan_y):
    """保持主轮视线不变，给整段双轮轨迹拟合固定的焦距和移轴量。"""
    import numpy as np

    points = np.asarray(frames)
    distance = setback * (1 + 0.017 * np.cos(np.linspace(0.0, math.pi, len(points))))
    depth = distance[:, None] - points[:, :, 2]
    if np.min(depth) <= 0:
        return 1.0, 0.0, 0.0
    coords = points[:, :, :2] / depth[:, :, None]
    lo = coords.min(axis=(0, 1))
    hi = coords.max(axis=(0, 1))
    extent = np.array([tan_x, tan_y])
    if np.max(np.maximum(-lo, hi) / extent) <= 0.8:
        return 1.0, 0.0, 0.0
    zoom = max(1.0, float(np.max((hi - lo) / (2 * 0.76 * extent))))
    shift = np.clip(0.425 * (lo + hi), hi - 0.78 * zoom * extent, lo + 0.78 * zoom * extent)
    return zoom, float(shift[0]), float(shift[1])


def _view_index(counts):
    """每个机位取七个时刻、每次探测十个轮廓点。先保证连续可见，再看整段遮挡。"""
    if min(counts[0]) >= 6 and sum(counts[0]) >= 45:
        return 0

    def score(i):
        return min(counts[i]) * 9 + sum(counts[i]) - i * 1.6

    # 三个平视机位能看清轮轴时保留地面和接触阴影，否则一起比较轮井视角。
    side = max(range(3), key=score)
    if min(counts[side]) >= 6 and sum(counts[side]) >= 49:
        return side
    continuous = (i for i, row in enumerate(counts) if min(row) > 0)
    return max(continuous, key=score, default=None)


def _wheel_view(scene, root, wheel, radius, depth, side, end, last):
    """为整个镜头选一个连续的观察方向，避免相机穿过车壳或在两轮之间跳动。"""
    import bpy
    from mathutils import Vector

    directions = (
        (side * math.radians(76) if side else end + .41, side * math.radians(26) if side else -.52),
        (end + .33, -.51),
    )
    # 优先保留有地面的正常侧拍。内藏轮和双联轮需要从轮井下方向内观察。
    views = [(*directions[0], .018, .094),
             (side * .92 if side else end - .61, .32 * (side or 1), .075, -.045),
             (side * 2.22 if side else end + .58, -.33 * (side or 1), .064, -.04),
             (*directions[0], -.89, -.24), (*directions[1], -.93, -.23),
             (directions[0][0]+pi, directions[0][1], -1.12, -.14),
             (*directions[0], -1.29, -.13), (*directions[1], -1.26, -.13)]

    def visible(dg, angle, tilt, center, axial):
        ray = Vector((sin(angle)*cos(tilt), -cos(angle)*cos(tilt), sin(tilt)))
        eye = center + ray * (8*radius)
        def project(axis):
            c = min(1., abs(axis.dot(axial)))
            return axis * (depth*c + radius*math.sqrt(1.-c*c))
        horizontal = Vector((cos(angle), sin(angle), 0.))
        u, v = project(horizontal), project(ray.cross(horizontal))
        hits = 0
        for x,y in ((0.,0.),(.49,0.),(-.49,0.),(0.,.49),(0.,-.49),
                    (.46,.44),(.46,-.44),(-.46,.44),(-.46,-.44),(0.,-.82)):
            direction = (center + x*u + y*v - eye).normalized()
            obj = scene.ray_cast(dg, eye, direction, distance=10*radius)[4]
            hits += obj == rotor
        return hits

    rotor = wheel.children[0]
    counts = [[] for _ in views]
    # 先检查全程最差视角，兼顾整段的可见程度。接触面朝下时为上方支架留一点纵深。
    try:
        for i in range(7):
            frame = round(last*i/6)
            scene.frame_set(frame)
            dg = bpy.context.evaluated_depsgraph_get()
            phase = .5-.5*cos(pi*frame/last)
            center = wheel.matrix_world.translation
            axial = wheel.matrix_world.to_quaternion() @ Vector((1, 0, 0))
            heading = root.matrix_world.to_quaternion().to_euler().z
            for scores,(a,b,c,d) in zip(counts,views):
                scores.append(visible(dg,a+b*phase+heading,c+d*phase,center,axial))
    finally:
        scene.frame_set(0)
    best = _view_index(counts)
    if best is None:
        print("OWL_VIEW BLOCKED", flush=True)
        raise ValueError("车轮被结构遮挡，无法可靠拍摄。")
    return views[best]


def _dolly(planes):
    """四个视锥面的最小距离。消除局部极值导致的镜头抽动，同时逐帧满足安全边界。"""
    import numpy as np

    p = np.asarray(planes)
    offsets = .5*(p[:,::2]-p[:,1::2])
    # 用整段轨迹对准画面，抑制轮圈旋转引起的包围盒变化。只做一次缓起缓停的推拉。
    u = np.linspace(0.,1.,len(p))
    basis = np.column_stack([np.cos(u*k*pi) for k in range(4)])
    offsets = basis @ np.linalg.lstsq(basis,offsets,rcond=None)[0]
    distances = np.maximum(p[:,::2]-offsets,p[:,1::2]+offsets).max(axis=1)
    change = float(np.clip((distances[0]-distances[-1])/float(np.max(distances)),-.21,.31))
    easing = 1.+(.5*change if abs(change)>.05 else .017)*np.cos(pi*u)
    dolly = easing * np.max(distances/easing)
    return offsets,dolly


def _inspection_backdrop(world, sky):
    # 检视棚由相机背板与实体柔光箱分开控制，背板不参与反弹光或金属反射。
    nodes = world.node_tree.nodes
    link = world.node_tree.links.new
    falloff = nodes.new("ShaderNodeVectorMath")
    falloff.operation = "DISTANCE"
    falloff.inputs[1].default_value = (.40, .62, 0)
    link(nodes.new("ShaderNodeTexCoord").outputs["Window"], falloff.inputs[0])
    fabric = nodes.new("ShaderNodeValToRGB")
    ramp = fabric.color_ramp
    ramp.interpolation = "EASE"
    ramp.elements[0].color = (.39, .485, .58, 1)
    ramp.elements[1].position = .87
    ramp.elements[1].color = (.062, .085, .119, 1)
    link(falloff.outputs["Value"], fabric.inputs[0])
    back = nodes.new("ShaderNodeBackground")
    link(fabric.outputs[0], back.inputs[0])
    mix = nodes.new("ShaderNodeMixShader")
    link(nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"], mix.inputs[0])
    link(sky.outputs[0], mix.inputs[1])
    link(back.outputs[0], mix.inputs[2])
    link(mix.outputs[0], next(node for node in nodes if node.type == "OUTPUT_WORLD").inputs["Surface"])


def render():
    import bpy
    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Vector

    # 只读本任务目录中的经过校验的内嵌模型。入口在 vehicle_film。
    target = Path.cwd()
    frames, width, height, quality, stage, camera, *options = sys.argv[sys.argv.index("--") + 1 :]
    detail = camera in ("wheel","suspension")
    underside = camera in ("underbody","suspension")
    steps = int(frames)
    preview = steps == 1
    completed = int(os.environ.get("OWL_VEHICLE_RESUME", "0"))
    if not 0 <= completed < steps:
        raise ValueError("续拍起始帧无效")
    random.seed(834)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(target / "carrier.glb"))
    s = bpy.context.scene
    s.render.engine = "CYCLES"
    s.render.resolution_x = int(width)
    s.render.resolution_y = int(height)
    s.render.resolution_percentage = 100
    s.render.fps = 24
    s.render.fps_base = 1
    s.render.image_settings.file_format = "PNG"
    s.render.image_settings.color_mode = "RGB"
    s.render.image_settings.color_depth = "8"
    s.render.image_settings.compression = 19
    s.render.use_persistent_data = True
    s.render.film_transparent = False
    s.render.use_motion_blur = not preview
    s.render.motion_blur_shutter = .26 if detail else .18 if underside else .35
    s.frame_start = 0
    # GLB 动画以秒为单位。按导入的真实时间轴拟合镜头，旧版四秒轨道同样适用。
    last = max(round(a.frame_range[1]) for a in bpy.data.actions)
    if not 48 <= last <= 288:
        raise ValueError("模型动画时间轴无效")
    s.frame_end = last
    s.cycles.use_adaptive_sampling = True
    s.cycles.adaptive_threshold = 0.012
    s.cycles.max_bounces = 6
    s.cycles.diffuse_bounces = 3
    s.cycles.glossy_bounces = 4
    s.cycles.transparent_max_bounces = 4
    s.cycles.sample_clamp_indirect = 4
    s.cycles.caustics_reflective = False
    s.cycles.caustics_refractive = False
    s.cycles.use_denoising = True
    s.cycles.denoiser = "OPENIMAGEDENOISE"
    s.cycles.device = "CPU"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    if os.environ.get("OWL_VEHICLE_CPU") != "1":
        for device in ("OPTIX", "CUDA", "HIP", "METAL"):
            try:
                prefs.compute_device_type = device
                prefs.get_devices()
                for hardware in prefs.devices:
                    hardware.use = hardware.type == device
                if any(h.use for h in prefs.devices):
                    s.cycles.device = "GPU"
                    if hasattr(s.cycles, "denoising_use_gpu"):
                        s.cycles.denoising_use_gpu = True
                    break
            except (TypeError, ValueError, RuntimeError):
                continue
    # 刚体的帧间运动模糊由对象变换计算，静态网格不需要缓存前后帧顶点。
    for obj in s.objects:
        if obj.type == "MESH" and hasattr(obj.cycles, "use_deform_motion"):
            obj.cycles.use_deform_motion = False
    cpu = s.cycles.device == "CPU"
    fine = quality == "fine"
    if cpu:
        if hasattr(s.cycles, "denoising_use_gpu"):
            s.cycles.denoising_use_gpu = False
        # 保留整帧分辨率、运动模糊和法线预滤波。暗部和近景的细金属件需要更多光线。
        close = detail or underside
        s.cycles.samples = (17 if close else 12) if fine else (6 if close else 4)
        s.cycles.adaptive_min_samples = (5 if close else 4) if fine else 2
        s.cycles.adaptive_threshold = (.05 if close else .056) if fine else (.065 if close else .078)
        s.cycles.use_animated_seed = False
        s.cycles.denoising_prefilter = "ACCURATE"
        s.cycles.max_bounces = 5 if fine else 4
        s.cycles.diffuse_bounces = 2
        s.cycles.glossy_bounces = 3
        if not fine:
            s.cycles.blur_glossy = .8
            s.cycles.sample_clamp_indirect = 3.
            if hasattr(s.cycles, "denoising_quality"):
                s.cycles.denoising_quality = "BALANCED"
    else:
        s.cycles.samples = 64 if quality == "fine" else 24
    if quality == "draft":
        # 快速看动作仍逐帧渲染。近景保留法线，整车减少一道降噪预处理。
        close = detail or underside
        s.cycles.samples = (3 if close else 2) if cpu else 8
        s.cycles.adaptive_min_samples = 2
        s.cycles.use_animated_seed = False
        s.cycles.max_bounces = 3
        s.cycles.glossy_bounces = 2
        s.cycles.diffuse_bounces = 2
        if cpu and not close and hasattr(s.cycles, "denoising_input_passes"):
            s.cycles.denoising_input_passes = "RGB_ALBEDO"
    print("OWL_DEVICE", s.cycles.device, flush=True)
    s.view_settings.view_transform = "AgX"
    s.view_settings.look = "AgX - Medium High Contrast"
    s.view_settings.exposure = -0.42
    s.world = bpy.data.worlds.new("Indirect daylight")
    sky = next(node for node in s.world.node_tree.nodes if node.type == "BACKGROUND")
    sky.inputs[0].default_value = (0.71, 0.82, 1.0, 1)
    sky.inputs[1].default_value = .19 if not underside else .14
    root = bpy.data.objects["Carrier"]
    s.frame_set(last)
    distance = -root.location.y
    dynamic = root.get("driveVersion") == 2
    if dynamic:
        w0, h0, l0 = root["dimensions"]
        scale = min(1. / l0, 1.30 / h0, 1.08 / w0)
    elif 0.05 < distance < 25:
        scale = 1.2 / distance
    else:
        raise ValueError("模型行驶轨迹无效")
    # 同比缩放整条运动轨迹，不改变轮胎滚动距离与轮周的比值。
    parent = bpy.data.objects.new("Scale", None)
    s.collection.objects.link(parent)
    parent.scale = (scale,) * 3
    root.parent = parent
    s.frame_set(0)
    bpy.context.view_layer.update()
    coords = [o.matrix_world @ Vector(corner) for o in s.objects if o.type == "MESH" for corner in o.bound_box]
    lo, hi = [Vector([fn(c[i] for c in coords) for i in range(3)]) for fn in (min, max)]
    if not (0.045 < hi.x-lo.x < 1.55 and 0.32 < hi.y-lo.y < 1.5 and .028 < hi.z < 1.55 and abs(lo.z)<.005):
        raise ValueError("模型尺寸或接地点无效")
    corners = [Vector((x, y, z)) for x in (lo.x, hi.x) for y in (lo.y, hi.y) for z in (lo.z, hi.z)]
    bounds = []
    if dynamic:
        import numpy as np

        # 高门架、长货叉和细长车体不宜用一个大盒子取景。按高度分层，轮组用自己的局部边界。
        for obj in (o for o in s.objects if o.type=="MESH"):
            boxes = []
            if obj.name=="Original housing":
                vertices = obj.data.vertices
                points = np.empty(3*len(vertices),dtype=np.float32)
                vertices.foreach_get("co",points)
                points = points.reshape((-1,3))
                z = points[:,2]
                layers = ((z-z.min())*(11.99/max(1.e-6,np.ptp(z)))).astype(np.int32)
                for layer in range(12):
                    part = points[layers==layer]
                    if part.size:
                        a,b = part.min(0),part.max(0)
                        boxes.extend(Vector((x,y,z)) for x in (a[0],b[0]) for y in (a[1],b[1]) for z in (a[2],b[2]))
            else:
                boxes = [Vector(v) for v in obj.bound_box]
            bounds.append((obj,boxes))

    if detail:
        # glTF 中原点是轴承中心。用非滚动轴向和轮廓定景，避免随胎纹抽动或镜头本身绕轴旋转。
        wheels = _wheel_nodes(s.objects)
        def center(wheel):
            m = wheel.matrix_world.translation
            return m.y,-m.x
        selected = int(options[0]) if options else 0
        wheel = wheels[selected-1] if selected else max(wheels,key=lambda q:
            (round(q["radius"],3), round(abs(center(q)[1]),2),-center(q)[0],-center(q)[1]))
        radius = scale*float(wheel["radius"])
        spindle = wheel.matrix_world.translation
        camera_side = 1 if spindle.x>=0 else -1
        side_view = abs(spindle.x)>.09*(hi.x-lo.x)
        direction = pi if spindle.y>0 else 0.
        depth = max(abs(p[0]) for p in wheel.children[0].bound_box)*scale
        if camera == "wheel":
            a0,da,b0,db = _wheel_view(s,root,wheel,radius,depth,camera_side if side_view else 0,direction,last)
            if b0 < 0:
                underside = True
                stage = "studio"
                sky.inputs[1].default_value = .14
                print("OWL_VIEW FROM_BELOW", flush=True)
        coil = bpy.data.objects.get("Strut_"+wheel.name[6:]) if camera=="suspension" else None
        forward = 1 if spindle.y<=.001 else -1
        ring = [(cos(i*pi/16),sin(i*pi/16)) for i in range(32)]
        mate = None
        group = [(wheel, radius, depth)]
        if dynamic and not coil and wheel.name[6:].isdigit():
            axes = [(q.parent.matrix_world.translation, q.matrix_world.translation, scale*float(q["radius"]),
                     q.matrix_world.to_quaternion() @ Vector((1,0,0))) for q in wheels]
            twin = _paired_wheels(axes).get(wheels.index(wheel))
            if twin is not None:
                mate = wheels[twin]
                group.append((mate, axes[twin][2], max(abs(p[0]) for p in mate.children[0].bound_box)*scale))

    def envelope():
        if detail and coil:
            matrix = coil.matrix_world
            return [matrix @ Vector(p) for p in coil.bound_box]
        if detail:
            out = []
            up = Vector((0,0,1))
            for rotor, r, half in group:
                axial = rotor.matrix_world.to_quaternion() @ Vector((1,0,0))
                tangent = axial.cross(up)
                loc = rotor.matrix_world.translation
                out.extend(loc+axial*x+(up*c+tangent*d)*r for x in (-half,half) for c,d in ring)
            return out
        if not dynamic:
            return [p+root.matrix_world.translation for p in corners]
        return [matrix @ p for obj,idx in bounds for matrix in (obj.matrix_world,) for p in idx]

    def point(obj, target):
        obj.rotation_euler = (Vector(target) - obj.location).to_track_quat("-Z", "Y").to_euler()

    def put(o):
        s.collection.objects.link(o)
        return o

    def color(inp, rgb):
        inp.default_value = (*rgb, 1)

    def shader(m):
        return next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")

    def mat(name, rgb, metal=0.0, rough=0.4, emit=0.0):
        m = bpy.data.materials.new(name)
        p = shader(m)
        color(p.inputs["Base Color"], rgb)
        p.inputs["Metallic"].default_value = metal
        p.inputs["Roughness"].default_value = rough
        if emit:
            color(p.inputs["Emission Color"], rgb)
            p.inputs["Emission Strength"].default_value = emit
        return m

    # 中途转为 CPU 时维持原来的表面纹理细节，避免地面和车身在切换帧跳变。
    light_textures = cpu and os.environ.get("OWL_VEHICLE_KEEP_GPU_TEXTURES") != "1"

    def micro(m, freq, strength, distance, rough=None):
        tree = m.node_tree
        new = tree.nodes.new
        pc = shader(m)
        ln = tree.links.new
        obj = new("ShaderNodeTexCoord")
        noise = new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = freq
        noise.inputs["Detail"].default_value = (2 if detail else 1) if light_textures else 3
        ln(obj.outputs["Object"], noise.inputs["Vector"])
        if strength:
            bump = new("ShaderNodeBump")
            bump.inputs["Strength"].default_value = strength
            bump.inputs["Distance"].default_value = distance
            ln(noise.outputs["Fac"], bump.inputs["Height"])
            ln(bump.outputs[0], pc.inputs["Normal"])
        if rough:
            rng = new("ShaderNodeMapRange")
            rng.inputs["From Min"].default_value = 0.2
            rng.inputs["From Max"].default_value = 0.8
            rng.inputs["To Min"].default_value = rough[0]
            rng.inputs["To Max"].default_value = rough[1]
            ln(noise.outputs["Fac"], rng.inputs["Value"])
            ln(rng.outputs[0], pc.inputs["Roughness"])

    floor = mat("Fine sealed concrete", (0.162, 0.184, 0.208), 0, 0.35)
    micro(floor, 145, 0.22, 0.00045)
    if stage=="factory":
        # 细磨混凝土有轻微的水泥色差和粗糙度变化，不在画面上叠加噪点。
        tree = floor.node_tree
        link = tree.links.new
        coord = tree.nodes.new("ShaderNodeTexCoord")
        cloud = tree.nodes.new("ShaderNodeTexNoise")
        cloud.inputs["Scale"].default_value = 1.75
        cloud.inputs["Detail"].default_value = (3 if fine else 2) if light_textures else (6 if fine else 3)
        cloud.inputs["Roughness"].default_value = .69
        link(coord.outputs["Object"],cloud.inputs["Vector"])
        tone = tree.nodes.new("ShaderNodeValToRGB")
        lo_tone,hi_tone = tone.color_ramp.elements
        lo_tone.position,lo_tone.color = .18,(.104,.112,.125,1.)
        hi_tone.position,hi_tone.color = .82,(.23,.237,.25,1.)
        link(cloud.outputs["Fac"],tone.inputs["Fac"])
        link(tone.outputs["Color"],shader(floor).inputs["Base Color"])
        # 复用色差纹理，降低 CPU 每条光线重复计算程序纹理的成本。
        roughness = tree.nodes.new("ShaderNodeMapRange")
        roughness.inputs["To Min"].default_value = .205
        roughness.inputs["To Max"].default_value = .456
        link(cloud.outputs["Fac"],roughness.inputs["Value"])
        link(roughness.outputs[0],shader(floor).inputs["Roughness"])
    else:
        micro(floor, 1.5, 0, 0, (.215,.38))
    for m in bpy.data.objects["Original housing"].data.materials:
        if m and m.node_tree:
            p = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if (
                p
                and p.inputs["Roughness"].default_value >= 0.99
                and p.inputs["Specular IOR Level"].default_value < 0.01
            ):
                p.inputs["Roughness"].default_value = 0.32
                p.inputs["Coat Weight"].default_value = 0.30
                p.inputs["Coat Roughness"].default_value = 0.23
                p.inputs["Specular IOR Level"].default_value = 0.42
    if dynamic:
        for m in list(bpy.data.materials):
            if not m.node_tree or not any(n.type=="BSDF_PRINCIPLED" for n in m.node_tree.nodes):
                continue
            mat_name = m.name.lower()
            p = shader(m)
            def match(words):
                return any(x in mat_name for x in words.split("|"))
            if p.inputs["Roughness"].is_linked:
                continue
            if match("烤漆|喷涂|粉末|enamel paint|powder coat|painted"):
                p.inputs["Coat Weight"].default_value = .26
                p.inputs["Coat Roughness"].default_value = .22
                micro(m, 280, .16, .000061, (.27,.36))
            elif match("玻璃|glass|亮面|灯罩"):
                p.inputs["Coat Weight"].default_value = .48
                p.inputs["Roughness"].default_value = .14
                p.inputs["Coat Roughness"].default_value = .085
            elif match("镀铬|不锈钢|chrome|stainless|铝合金|轮毂"):
                p.inputs["Metallic"].default_value = .87
                micro(m, 350, .14, .000039, (.19,.28))
            elif match("橡胶|实心胎|rubber|tire|tyre|聚氨酯") and not mat_name.startswith("drive /"):
                micro(m, 540, .21, .000159, (.45,.64))
            elif match("货叉|石墨|钢板|制动|brushed|fork blade"):
                p.inputs["Metallic"].default_value = .61
                micro(m, 305, .16, .00007, (.29,.39))
    for item, noise, dist, r in [
        ("Tire", 410, 0.00032, (0.53, 0.72)),
        ("Sidewall", 630, 0.00019, (0.44, 0.6)),
        ("Enamel", 235, 0.00006, (0.27, 0.32)),
        ("Hub", 330, 0.00007, (0.29, 0.36)),
        ("Satin", 405, 0.00007, (0.27, 0.36)),
        ("Rim", 320, 0.00005, (0.20, 0.28)),
    ]:
        m = bpy.data.materials.get("Drive / " + item)
        if m:
            micro(m,noise,.23 if item in ("Tire","Sidewall") else .10,dist,r)
    anth = mat("Anodised steel", (0.065, 0.091, 0.137), 0.72, 0.34)
    steel = mat("Spun stainless", (0.48, 0.56, 0.64), 0.86, 0.24)
    galv = mat("Galvanised steel", (0.48, 0.51, 0.53), 0.48, 0.38)
    pale = mat("Cool white paint", (0.64, 0.70, 0.75), 0.10, 0.38)
    dark = mat("Charcoal rubber", (0.012, 0.024, 0.038), 0.03, 0.56)
    line = mat("White enamel", (0.73, 0.76, 0.74), 0, 0.39)
    joint = mat("Expansion strip", (0.096, 0.12, 0.144), 0.06, 0.52)
    blue = mat("Blue powder coat", (0.018, 0.125, 0.33), 0.2, 0.34)
    yellow = mat("Amber aisle marks", (0.92, 0.46, 0.043), 0.18, 0.33)
    window = mat("Soft glazing", (0.72, 0.855, 1), 0.11, 0.19, 1.68)
    led = mat("Light strip", (0.8, 0.92, 1), 0.02, 0.22, 7)
    lamp = mat("Ready indicator", (0.018, 0.72, 0.49), 0.12, 0.19, 4)
    brown = mat("Kraft packaging", (0.38, 0.219, 0.105), 0.02, 0.61)
    kraft = mat("Corrugated box", (0.49, 0.32, 0.19), 0.01, 0.62)
    blue_bin = mat("Blue polymer",(.012,.115,.30),.02,.36)
    badge = mat("Paper label",(.78,.785,.76),.01,.63)
    wood = mat("Pallet",(.50,.28,.114),.01,.58)
    tape = mat("Packing tape",(.286,.146,.05),.01,.28)

    if light_textures and stage=="factory":
        # 窗口和灯带只保留发光外观及反射。工位照明已有对应面光源，避免每条光线重复抽样小三角面。
        for fixture in (window,led,lamp):
            if hasattr(fixture.cycles,"emission_sampling"):
                fixture.cycles.emission_sampling = "NONE"

    def tote(x,y,z):
        # 可堆叠周转箱，带回边、加强筋和插卡槽。
        block("Bin",(x,y,z+.137),(.58,.696,.274),blue_bin,.012)
        for stripe in (.033,.217,.261):
            block("Bin rim",(x,y,z+stripe),(.597,.711,.018),blue_bin,.004)
        for k in range(7):
            yy = y+(k-3)*.096
            block("Rib",(x+.294,yy,z+.122),(.014,.009,.184),blue_bin)
        for k in range(5):
            xx = x+(k-2)*.113
            block("Rib",(xx,y-.349,z+.122),(.014,.009,.184),blue_bin)
        block("Pocket",(x+.302,y-.105,z+.143),(.008,.168,.113),anth)
        block("Card",(x+.307,y-.105,z+.143),(.003,.157,.092),badge)
        for i in range(11):
            block("Stroke",(x+.309,y-.165+i*.012,z+.148),(.001,.003+.001*(i%3),.046),dark)

    def pallet(x,y,z):
        for dx in (-.235,0,.235):
            block("Runner",(x+dx,y,z+.045),(.092,.783,.084),wood,.005)
        for k in range(5):
            block("Deck board",(x,y-.324+k*.162,z+.097),(.645,.142,.024),wood,.003)
    groups = {}
    cylinders = {}

    def block(name, loc, size, m, bevel=0):
        # 批量烘入同材质的静态箱体。仅运动部件需要各自的对象和依赖图节点。
        key = m.name,bevel
        label,material,verts,faces = groups.setdefault(key,(name,m,[],[]))
        start = len(verts)
        a,b,c = [v*.5 for v in size]
        verts.extend((loc[0]+x,loc[1]+y,loc[2]+z) for z in (-c,c) for y in (-b,b) for x in (-a,a))
        faces.extend(tuple(start+k for k in f) for f in
                     ((0,2,3,1),(4,5,7,6),(0,1,5,4),(2,6,7,3),(0,4,6,2),(1,3,7,5)))

    def build_sets():
        for (_,bevel),(name,m,verts,faces) in groups.items():
            mesh = bpy.data.meshes.new(name)
            mesh.from_pydata(verts,[],faces)
            mesh.materials.append(m)
            mesh.update()
            obj = put(bpy.data.objects.new(name,mesh))
            if bevel:
                b = obj.modifiers.new("Edge roll","BEVEL")
                b.width = bevel
                b.segments = 3
                b.harden_normals = True
        for obj in s.objects:
            if obj.type=="MESH" and not obj.parent:
                if underside:
                    obj.visible_camera = False
                if hasattr(obj.cycles,"use_motion_blur"):
                    obj.cycles.use_motion_blur = False

    def cylinder(name, loc, axis, r, length, m):
        key = (r,length,m.name)
        mesh = cylinders.get(key)
        if mesh is None:
            n = 24
            mesh = bpy.data.meshes.new(name)
            verts = [(r*cos(2*pi*i/n),r*sin(2*pi*i/n),z) for z in (-length/2,length/2) for i in range(n)]
            mesh.from_pydata(verts,[],[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)]
                              +[tuple(range(n-1,-1,-1)),tuple(range(n,2*n))])
            mesh.materials.append(m)
            mesh.update()
            for i in range(n):
                mesh.polygons[i].use_smooth = True
            cylinders[key] = mesh
        o = put(bpy.data.objects.new(name, mesh))
        o.location = loc
        o.rotation_euler = Vector(axis).to_track_quat("Z","Y").to_euler()
        return o

    def area(name, loc, aim, size, power, hue):
        a = bpy.data.lights.new(name, "AREA")
        a.energy = power
        a.shape = "RECTANGLE"
        a.size = size[0]
        a.size_y = size[1]
        a.color = hue
        o = put(bpy.data.objects.new(name, a))
        o.location = loc
        point(o, aim)
        return o

    # Cast floor and factory lane. All dimensions are scaled to the generated carrier.
    if underside:
        # 维修观察视角，使用无地面的检视棚，避免地面挡住悬挂和车桥。
        _inspection_backdrop(s.world, sky)
        block("Light tent",(0,-.5,5.6),(36,38,.20),pale)
        area("Service light",(1.2,-2.,-2.),(0,-.75,.1),(3.3,1.6),266,(.96,.98,1.))
        area("Bench bounce",(-2.,1.,-1.1),(0,-.7,.1),(2.0,.96),148,(1.,.87,.75))
        area("Inspection strip",(-.83,-2.1,-.53),(.0,-1.,.08),(.20,2.45),76,(.7,.82,1.))
        area("Lateral fill",(1.75,.38,-.42),(0,-.8,.10),(.35,2.23),64,(.86,.94,1.))
    else:
        block("Factory floor", (0, 0, -0.15), (32, 38, 0.30), floor)
    if stage == "factory":
        # 以整车转弯时扫过的最大宽度布置演示通道，保证车尾和货叉也在线内。
        left,right = -.95,.95
        if dynamic:
            for i in range(0,last+1,max(1,last//32)):
                s.frame_set(i)
                xs = [p.x for p in envelope()]
                left,right = min(left,min(xs)-.26),max(right,max(xs)+.26)
            s.frame_set(0)
        for x in (left,right):
            block("Aisle edge",(x,-.5,.00016),(.038,17,.00030),line)
            for i in range(-15,16):
                block("Lane dash",(x+math.copysign(.083,x),.534*i,.00020),(.054,.247,.00039),yellow)
        for y in (-3.5,-.1,2.6):
            for side,x in ((-1,left),(1,right)):
                xx = x+side*.30
                for sign in (-1,1):
                    block("Staging mark",(xx,y+sign*.302,.00014),(.155,.026,.00026),line)
                    block("Staging mark",(xx-side*.064,y+sign*.212,.00015),(.026,.155,.00028),line)
        for x in (-4.2, -1.5, 1.2, 3.9, 6.6):
            block("Joint", (x, 0, 0.0001), (0.005, 37, 0.000195), joint)
        for y in (-5.48, -2.58, 0.32, 3.22, 6.12):
            block("Joint", (0, y, 0.00011), (31, 0.005, 0.00021), joint)
        # Framed glass and columns.
        block("Window wall", (-6.0, 0, 2.75), (0.09, 24, 6.0), window)
        block("Rear wall", (0, 8.8, 2.75), (22, 0.13, 6.0), pale)
        block("Skirting", (-5.86, 0, 0.27), (0.26, 24, 0.54), galv)
        for i in range(-8, 8):
            y = 1.45 * i
            block("Upright", (-5.82, y, 2.82), (0.19, 0.07, 5.54), anth)
            if i % 3 == 0:
                block("Support", (-5.69, y, 2.65), (0.34, 0.34, 5.3), pale, 0.019)
                block("Guard", (-5.69, y, 0.25), (0.40, 0.40, 0.5), yellow, 0.016)
                block("Truss", (0, y, 4.75), (12, 0.14, 0.33), galv, 0.01)
        for i in range(1, 5):
            block("Glazing rail", (-5.80, 0, 0.55 + i * 1.19), (0.16, 23, 0.047), steel)
        for x in (-4, -1, 2, 5):
            block("Ceiling strip", (x, 0.0, 4.58), (0.18, 16, 0.07), led)
            block("Conduit", (x - 0.2, 0.0, 4.50), (0.06, 16, 0.05), anth)
        block("Ceiling", (0.0, 0.0, 5.17), (14.0, 22.0, 0.15), galv)
        # Live roller conveyor and packing stations beside aisle.
        for segment in range(3):
            cy = segment * 3.45 - 2.16
            cx = min(-2.83,left-1.04)
            for side in (-1, 1):
                x = cx + side * 0.34
                block("Roller bracket", (x, cy, 0.7), (0.051, 3.42, 0.135), galv, 0.005)
                block("Rubber trim", (x, cy, 0.689), (0.054, 3.41, 0.025), anth, 0.004)
                for dy in (-1.41, 0, 1.41):
                    block("Post", (x, cy + dy, 0.33), (0.069, 0.069, 0.66), anth, 0.006)
                    block("Levelling block", (x, cy + dy, 0.03), (0.106, 0.106, 0.06), steel, 0.007)
                block("Support", (x, cy, 0.25), (0.047, 3.0, 0.048), galv, 0.003)
            for i in range(43):
                cylinder("Roller", (cx, cy - 1.64 + 0.078 * i, 0.755), (1, 0, 0), 0.033, 0.65, steel)
            for dx in (-0.32, 0.32):
                block("Bearing pad", (cx + dx, cy + 0.52, 0.692), (0.083, 0.165, 0.16), blue, 0.009)
            block("Module", (cx + 0.405, cy - 0.83, 0.58), (0.1, 0.49, 0.25), pale, 0.016)
            block("Indicator", (cx + 0.46, cy - 0.70, 0.6), (0.02, 0.052, 0.035), lamp, 0.006)
            for dy in (-1.12, 0.61):
                if segment == 1 and dy > 0:
                    continue
                h = random.choice((0.26, 0.39, 0.32))
                y = cy + dy
                if (segment==1 and dy<0) or (segment==0 and dy>0):
                    tote(cx,y,.789)
                else:
                    block("Carton", (cx, y, .789+h/2), (.48,.54,h), random.choice((brown,kraft)),.005)
                    block("Packing band",(cx,y,.789+h/2),(.062,.545,h+.003),tape,.001)
                    block("Label",(cx+.241,y-.064,.838+h*.48),(.003,.188,.113),badge)
                    for k in range(12):
                        block("Stroke",(cx+.243,y-.134+k*.011,.838+h*.49),(.001,.004+.002*(k%3),.052),dark)
                    block("Tape",(cx+.242,y+.146,.789+h/2),(.003,.037,h),tape)
            for dy in (-1.36,1.33):
                block("Guide rail",(cx+.439,cy+dy,.266),(.081,.226,.533),yellow,.013)
                for dz in (.201,.359):
                    block("Guide band",(cx+.439,cy+dy,dz),(.085,.23,.052),dark,.005)
            for k in range(11):
                cylinder("Axle plug",(cx+.372,cy-1.48+k*.29,.714),(1,0,0),.014,.026,anth)
        # Pallet shelving and electrical cabinets.
        for x in (-3.38, -1.85, -.32, 1.21, 2.74, 4.27, 5.80):
            for y in (5.33, 6.31):
                block("Rack", (x, y, 1.93), (0.072, 0.09, 3.86), blue, 0.005)
                block("Floor guard", (x, y, 0.18), (0.16, 0.16, 0.36), yellow, 0.006)
            if x>5.75:
                continue
            for z in (0.23, 1.32, 2.41, 3.50):
                block("Crossbeam", (x + 0.761, 5.79, z), (1.54, 0.97, 0.095), yellow, 0.008)
                for i in range(2):
                    item_h = random.choice((0.42, 0.65, 0.83))
                    if random.random() < 0.18:
                        continue
                    xx = x+.42+i*.696
                    pallet(xx,5.78,z+.048)
                    if random.random()<.32:
                        for row in range(2):
                            tote(xx,5.78,z+.157+row*.275)
                    else:
                        block("Carton",(xx,5.78,z+.157+item_h/2),(.631,.781,item_h),
                              random.choice((kraft,brown)),.006)
                        block("Strap",(xx+.076,5.78,z+.157+item_h/2),(.049,.786,item_h+.002),tape)
                        block("Label",(xx-.154,5.388,z+.309),(.167,.005,.11),badge)
                block("Location",(x+.173,5.301,z),(.188,.01,.049),line)
        for y in (0.33, 1.64, 2.95):
            block("Bay", (-4.33, y, 1.05), (0.88, 1.29, 2.1), pale, 0.034)
            block("Handle", (-3.87, y - 0.36, 1.16), (0.043, 0.043, 0.24), anth, 0.008)
            block("Control", (-3.88, y - 0.36, 1.5), (0.035, 0.18, 0.1), blue, 0.006)
    else:
        block("Studio backdrop", (0.0, 6.0, 2.52), (20, 0.15, 5.05), pale)
        block("Studio wall", (-6.0, 0.0, 2.52), (0.15, 14, 5.05), pale)
    if dynamic or camera=="rear":
        # 保证绕到车尾仍有实体背景。轨迹前后各留出相机和货叉的距离。
        block("End wall", (0., -8.2, 2.63), (21., .12, 5.4), pale)
        block("Right wall", (7.75, 0., 2.63), (.12, 20., 5.4), pale)
        if stage == "factory":
            for bay in (-5.2,-1.5,2.2,5.9):
                block("Door reveal", (bay,-8.09,1.8), (3.28,.22,3.62),galv)
                block("Roller shutter", (bay,-7.96,1.73), (3.06,.053,3.43),pale)
                for k in range(12):
                    block("Door profile", (bay,-7.918,.284*(k+1)),(3.06,.035,.017),galv)
                for dx in (-1.43,1.43):
                    block("Bollard", (bay+dx,-7.67,.36), (.137,.137,.72),yellow,.024)
                    block("Reflector band", (bay+dx,-7.67,.57), (.143,.143,.086),anth,.012)
            for x in (-4.5,-1.3,1.9,5.1):
                block("High light", (7.645,x,2.75),(.06,2.83,1.92),window)
                block("Mullion", (7.59,x,2.75),(.06,.05,1.98),anth)
                block("Steel column", (7.60,x-1.55,2.56),(.17,.21,5.16),galv)
        area("Bounce panel", (3.3,-4.65,3.23),(.0,-1.1,.52),(3.4,1.8),78,(.89,.95,1.))
    build_sets()
    # Wide key, cool glazing, bounced fill and reflector.
    area("Daylight from monitors", (-4.62, -1.6, 3.25), (0, -0.4, 0.25), (4.8, 2.68), 624, (0.72, 0.86, 1.0))
    area("North light", (1.04, -2.5, 3.64), (0, -0.42, 0.18), (3.25, 2.4), 178, (1.0, 0.93, 0.84))
    area("Edge strip", (-0.75, 2.83, 2.75), (0, -0.36, 0.24), (4.1, 0.55), 237, (0.68, 0.82, 1.0))
    area("Fill", (3.3, 0.2, 1.61), (0, -0.5, 0.23), (3.0, 1.6), 47, (0.88, 0.93, 1))
    area("Assembly lamp", (0, 4.16, 3.8), (0, 5, 0.21), (5.0, 1.4), 294, (1.0, 0.89, 0.77))
    area("Reflector", (0.2, -3.27, 1.01), (0, -0.42, 0.19), (1.8, 0.69), 18, (0.94, 0.96, 1.0))
    camdata = bpy.data.cameras.new("Dolly")
    cam = put(bpy.data.objects.new("Dolly", camdata))
    s.camera = cam
    camdata.lens = 53
    camdata.sensor_width = 36
    camdata.clip_start = 0.012
    camdata.dof.use_dof = True
    camdata.dof.aperture_fstop = 6.3 if dynamic and hi.z>.5 else 3.8
    if detail and coil:
        # 从轮拱内侧观察弹簧与减振器。焦点随下支点移动，弹簧上端跟随车身。
        camdata.lens = 12.
        camdata.clip_start = .018*radius
        camdata.dof.aperture_fstop = 14.
        emitter = area("Inspection loupe",(0,0,0),(1,0,0),(.42*radius,.38*radius),
                       2.3*radius**2,(.93,.97,1.))
        emitter.parent = coil
        emitter.location = (camera_side*.19*radius/scale,.49*radius/scale,-forward*.71*radius/scale)
        emitter.rotation_euler = Vector((-camera_side*.19,0,forward*.71)).to_track_quat("-Z","Y").to_euler()
    elif detail:
        camdata.clip_start = min(.008, .12*radius)
        camdata.dof.aperture_fstop = max(11., min(38.,1.16/radius))
        if underside:
            # 贴近维修观察方向的小型柔光板，透过轮井开口补亮胎侧与支架。
            fill = area("Inspection bounce", (0,0,0), (0,0,-1), (4.1*radius, 1.8*radius),
                        540*radius**2, (0.92, 0.97, 1.0))
            fill.parent = cam
            fill.location = (1.82*radius, 1.6*radius, -1.15*radius)
            fill.rotation_euler = Vector((-1.82, -1.6, -5.8)).to_track_quat("-Z", "Y").to_euler()
    camdata.dof.aperture_blades = 9
    # 先拟合整条轨迹，再用单一镜头距离拍摄。远近不随车轮旋转产生抽动。
    width, height = int(width), int(height)
    tan_x, tan_y = [18 * v / (camdata.lens * max(width, height)) for v in (width, height)]
    trajectory = []
    setback = 0
    planes = []
    paired_frames = []
    for i in range(last+1):
        s.frame_set(i)
        u = i / last
        eased = 0.5 - 0.5 * cos(u * pi)
        theta = math.radians(
            {
                "front": 14 + 14 * eased,
                "side": 84 - 9 * eased,
                "low": 52 + 21 * eased,
                "rear": 145 - 25 * eased,
                "overhead": 21 + 50 * eased,
                "underbody": 38 + 48 * eased,
                "wheel": 0.,
                "suspension": -camera_side*(36+34*eased) if detail else 0.,
                "follow": 31 + 42 * (0.5 - 0.5 * cos(pi * (0.15 + 0.85 * u))),
            }[camera]
        )
        tilt = 0.18 + 0.19 * sin(pi * u) - 0.065 * eased
        if camera == "side":
            tilt = 0.115 + 0.079 * sin(pi * u)
        if camera == "low":
            tilt = .074 + .052*eased
        if camera == "rear":
            tilt = .265 - .085*eased
        if camera == "overhead":
            tilt = 1.10 + .125*eased
        if camera=="wheel":
            theta,tilt = a0+da*eased,b0+db*eased
        elif detail:
            if not side_view:
                theta = direction + .41 - .52*eased
            tilt = -.87-.28*eased
            if coil:
                theta = (0 if forward>0 else pi) + camera_side*forward*(.07+.11*eased)
                tilt = -.27+.28*eased
        if dynamic:
            # 跟住转向的车身，保留部分相对绕拍。跨过 ±π 时保持欧拉角连续。
            heading = root.matrix_world.to_quaternion().to_euler().z
            theta += heading * (.73 if camera=="follow" else 1.)
        if camera == "underbody":
            # 高门架从车底看会遮挡取景范围。根据整车高宽比抬升视线，保留轮架全貌和转场空间。
            tilt = -.77-.61*eased
            if dynamic and h0 > .72*l0:
                angle = min(.80, math.atan2(.78*min(w0,l0),h0))
                tilt = -math.pi/2 + angle*(1.-.76*eased)
        if not detail and height > width and camera not in ("overhead","underbody"):
            tilt += 0.16
        backwards = Vector((sin(theta) * cos(tilt), -cos(theta) * cos(tilt), sin(tilt)))
        orientation = (-backwards).to_track_quat("-Z", "Y")
        right = orientation @ Vector((1, 0, 0))
        up = orientation @ Vector((0, 1, 0))
        aim = Vector((0, -0.035 - 0.021 * sin(pi * u), hi.z * 0.445))
        if dynamic:
            aim = Vector((0,-.02*(hi.y-lo.y),hi.z*(.465 if hi.z>.55 else .45)))
        origin = root.matrix_world.translation
        if detail:
            aim = wheel.matrix_world.translation - origin
            aim.z += radius*(.36 if camera=="suspension" else .04)
            if coil:
                aim = coil.matrix_world.translation - origin
                aim.z += radius*.445
            elif camera=="suspension" and side_view:
                aim -= (root.matrix_world.to_quaternion() @ Vector((camera_side,0,0)))*radius*.32
        frame = [corner-origin-aim for corner in envelope()]
        if dynamic and not detail:
            # 近端比远端占据的画幅大。用四个视锥面直接解取景中心，兼顾细长门架和伸出货叉。
            sx,sy = tan_x*.84,tan_y*.84
            xyz = np.asarray(frame) @ np.array([right,up,backwards]).T
            x,y,z = xyz.T
            planes.append([(z+t).max() for t in (x/sx,-x/sx,y/sy,-y/sy)])
        else:
            if detail and mate:
                paired_frames.append(np.asarray(frame) @ np.array([right,up,backwards]).T)
                frame = frame[:2 * len(ring)]
            coverage = .83 if detail and coil else .68 if detail else .84
            for v in frame:
                extent = max(abs(v.dot(right)) / tan_x, abs(v.dot(up)) / tan_y)
                setback = max(setback, v.dot(backwards) + extent / coverage)
        trajectory.append((aim + origin, backwards, orientation))
    if planes:
        offsets,dolly = _dolly(planes)
    if paired_frames:
        zoom, dx, dy = _pair_lens(paired_frames, setback, tan_x, tan_y)
        camdata.lens /= zoom
        camdata.shift_x = dx * camdata.lens / camdata.sensor_width
        camdata.shift_y = dy * camdata.lens / camdata.sensor_width
    for i, (aim, backward, orientation) in enumerate(trajectory):
        if planes:
            ax,ay = offsets[i]
            aim += orientation @ Vector((ax*sx,ay*sy,0.))
            dist = float(dolly[i])
        else:
            dist = setback * (1 + 0.017 * cos(pi * i / last))
        cam.location = aim + backward * dist
        cam.rotation_euler = orientation.to_euler("XYZ",cam.rotation_euler) if i else orientation.to_euler()
        camdata.dof.focus_distance = dist - (.135*radius if detail and coil else .65*depth if detail else .12)
        for field in ("location", "rotation_euler"):
            cam.keyframe_insert(data_path=field, frame=i)
        camdata.dof.keyframe_insert(data_path="focus_distance", frame=i)
    s.render.frame_map_old = last
    s.render.frame_map_new = last if preview else steps - 1
    s.frame_end = s.render.frame_map_new
    for i in range(completed, steps):
        s.frame_set(round(last*.375) if preview else i)
        bpy.context.view_layer.update()
        points = [world_to_camera_view(s, cam, c) for c in envelope()]
        margin = min(min(v.x, 1.0 - v.x, v.y, 1.0 - v.y) for v in points)
        if min(v.z for v in points) <= 0 or margin < 0.05:
            raise ValueError("轮组超出构图范围" if detail else "整车超出构图范围")
        s.render.filepath = str(target / f"{i:04}.png")
        bpy.ops.render.render(write_still=True)
        print("OWL_FRAME", i + 1, round(margin, 5), round(root.matrix_world.translation.y, 6), flush=True)


if __name__ == "__main__":
    render()
