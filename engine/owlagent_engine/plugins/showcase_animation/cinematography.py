"""镜头内使用稳定的几何测距和世界坐标灯位。只在读取副本的渲染进程中执行。"""
import bpy
from mathutils import Vector


def _sample(scene):
    camera = scene.camera
    if not camera or camera.data.type != "PERSP":
        return None
    deps = bpy.context.evaluated_depsgraph_get()
    eye = camera.matrix_world.translation
    rot = camera.matrix_world.to_quaternion()
    top_r, bottom_r, bottom_l, top_l = camera.data.view_frame(scene=scene)
    forward = rot @ Vector((0, 0, -1))
    depths = []
    for x in (.16, .34, .5, .66, .84):
        for y in (.21, .5, .79):
            ray = top_l.lerp(top_r, x).lerp(bottom_l.lerp(bottom_r, x), y)
            ok, pos, _, _, obj, _ = scene.ray_cast(deps, eye, rot @ ray.normalized(),
                                                    distance=camera.data.clip_end)
            if ok and not obj.hide_render:
                depths.append((pos - eye).dot(forward))
    if len(depths) < 4 or min(depths) <= camera.data.clip_start * 2:
        return None
    distance = sorted(depths)[len(depths) // 3]
    return eye, rot, forward, distance, min(depths)


def _softbox(scene, sample, style):
    eye, rot, forward, depth, _ = sample
    unit = max(.0001, scene.unit_settings.scale_length)
    if style == "原景" or not .1 < depth * unit < 40 or abs(forward.z) > .96:
        return []
    # 不跟随相机逐帧移动。长边形成窄高光，地面接触影由实际光源遮挡产生。
    right = rot @ Vector((1, 0, 0))
    up = Vector((0, 0, 1))
    target = eye + forward * depth
    span = min(depth * .57, 4.5 / unit)
    deps = bpy.context.evaluated_depsgraph_get()
    lights = []
    for side, back, high, power, color in (
        (-.67, .75, .73, 12, (1., .924, .825)),
        (.48, -.64, .81, 10, (.735, .856, 1.)),
    ):
        delta = (right * side - forward * back + up * high) * span
        # 回溯光路，避免把灯放进墙体、货物或低矮天花板。
        for attempt in range(3):
            pos = target + delta
            if not scene.ray_cast(deps, pos, -delta.normalized(), distance=delta.length * .7)[0]:
                break
            # 狭窄过道收拢灯位，不穿过货架补光。
            delta = (right * side * (.48 if attempt == 0 else .2)
                     - forward * (.85 if back > 0 else -.38) + up * high) * span
        else:
            continue
        data = bpy.data.lights.new("Owl softbox", "AREA")
        obj = bpy.data.objects.new(data.name, data)
        scene.collection.objects.link(obj)
        obj.location = pos
        obj.rotation_euler = (-delta).to_track_quat("-Z", "Y").to_euler()
        data.shape = "RECTANGLE"
        data.size = span * (1.02 if back > 0 else .8)
        data.size_y = span * (.49 if back > 0 else .23)
        data.energy = power * span ** 2 * (1. if style == "展厅" else .48)
        data.color = color
        lights.append(obj)
    # 靠近机件时给轮底一张低位反光板。灯位只在切镜时确定，不跟随相机跳动。
    if lights and .25 < depth*unit < 2.45 and .07 < target.z*unit < 1.1:
        lift = min(.19/unit, .24*span)
        delta = (right * -.43 - forward * .57)*span + up*lift
        pos = target + delta
        if not scene.ray_cast(deps, pos, -delta.normalized(), distance=delta.length*.74)[0]:
            card = bpy.data.lights.new("Owl low bounce", "AREA")
            card.shape = "RECTANGLE"
            card.size, card.size_y = span*1.14, span*.33
            card.energy = (6.4 if style == "展厅" else 4.9)*span**2
            card.color = (.88, .93, 1.)
            card.specular_factor = .45
            obj = bpy.data.objects.new(card.name, card)
            scene.collection.objects.link(obj)
            obj.location = pos
            obj.rotation_euler = (-delta).to_track_quat("-Z","Y").to_euler()
            lights.append(obj)
    return lights


def _finish(style):
    # 只为程序生成的环氧漆层增加薄清漆。保留纹理、底层粗糙度和法线。
    for mat in bpy.data.materials:
        if not mat.node_tree or mat.library or mat.node_tree.animation_data:
            continue
        if not any(word in mat.name.casefold() for word in ("epoxy floor", "环氧地坪", "环氧地面")):
            continue
        nodes = mat.node_tree.nodes
        shaders = [n for n in nodes if n.type == "BSDF_PRINCIPLED"]
        if len(shaders) != 1 or any(n.type in {"TEX_IMAGE", "GROUP"} for n in nodes):
            continue
        pins = shaders[0].inputs
        coat, gloss = pins.get("Coat Weight"), pins.get("Coat Roughness")
        if coat and gloss and not (coat.is_linked or gloss.is_linked or coat.default_value):
            coat.default_value = .36 if style == "展厅" else .16
            gloss.default_value = .195


class Director:
    def __init__(self, scene, job):
        self.scene = scene
        self.frames = job["frames"]
        self.notes = []
        self.starts = {spec["offset"]: spec for spec in job.get("shots", [])}
        self.style = job.get("lighting", "原景")
        if self.style != "原景":
            _finish(self.style)
        self.lights = []
        self.cam = None

    def prepare(self, i):
        if self.cam:
            self.cam.delta_location = self.origin
        if i not in self.starts:
            return
        self.cam = None
        for lamp in self.lights:
            lamp.hide_render = True
        self.lights = []
        scene = self.scene
        spec = self.starts[i]
        count, mode = spec["count"], spec["move"]
        note = {"机位": "原机位", "补光数": 0}
        self.notes.append(note)
        if self.style == "原景" and mode == "原机位":
            return
        distances = []
        fixed = False
        for at in dict.fromkeys((0, count - 1, count // 2, count // 4, (count - 1) * 3 // 4)):
            scene.frame_set(self.frames[i + at])
            sample = _sample(scene)
            if not sample:
                return
            distances.append(sample)
            fixed |= scene.camera.delta_location.length > .00001
        sample = distances[2] if len(distances) > 2 else distances[-1]
        eye, rot, forward, depth, near = sample
        self.lights = _softbox(scene, sample, self.style)
        note.update(补光数=len(self.lights), 测距米=round(depth * scene.unit_settings.scale_length, 3))
        camera = scene.camera
        print("OwlAgent light", i, len(self.lights), "depth", round(depth, 3), flush=True)
        # 不覆盖约束、父级变换、移轴、驱动或用户编排的复杂镜头运动。
        if mode == "原机位" or fixed or camera.parent or camera.constraints:
            return
        if camera.data.shift_x or camera.data.shift_y or (camera.animation_data and camera.animation_data.drivers):
            return
        if mode == "自动":
            start, end = distances[:2]
            if (end[0] - start[0]).length > .025 * depth or start[2].angle(end[2]) > .035:
                return
            mode = "推进"
            strength = .026
        else:
            strength = .105 if mode == "特写" else .057
        safe = min(s[4] for s in distances)
        if safe < depth * .28:
            return
        # 以最窄的视场为限。长焦或近景下，横移不超过可见画幅的 8%。
        spans = camera.data.view_frame(scene=scene)
        self.travel = min(safe * .15, depth * strength)
        if mode in ("左移", "右移", "升镜"):
            direction = {"左移": (-1, 0, 0), "右移": (1, 0, 0), "升镜": (0, 1, 0)}[mode]
            span = (spans[0] - spans[1 if mode == "升镜" else 3]).length / abs(spans[0].z)
            self.travel = min(self.travel, depth * span * .08)
            deps = bpy.context.evaluated_depsgraph_get()
            for origin, rotation, _, _, _ in distances:
                if scene.ray_cast(deps, origin, rotation @ Vector(direction), distance=self.travel * 1.5)[0]:
                    return
            self.direction = Vector(direction)
        else:
            self.direction = Vector((0, 0, -1))
        note.update(机位=mode, 最大偏移米=round(self.travel * scene.unit_settings.scale_length, 4))
        self.i, self.mode, self.count = i, mode, count
        self.cam, self.origin = camera, camera.delta_location.copy()

    def move(self, i):
        if self.cam is None or self.cam != self.scene.camera:
            return
        t = (i - self.i) / max(1, self.count - 1)
        # 两端速度与加速度归零。近景短行程也避免机位起停时出现顿挫。
        phase = t ** 3 * (10 - 15 * t + 6 * t ** 2)
        fraction = {"拉远": 1 - phase, "特写": .78 + .22 * phase}.get(self.mode, phase)
        forward = self.cam.matrix_world.to_quaternion() @ self.direction
        self.cam.delta_location = self.origin + forward * (self.travel * fraction)
        bpy.context.view_layer.update()
