"""在只读工程的渲染副本中细化工业表面。保留原有着色分区、贴图与装配尺寸。"""
import math

import bpy


def sampling(scene, samples, original=False):
    """反射高光采用法线、反照率和亮度引导的空间降噪。帧间共享采样序列。"""
    cy = scene.cycles
    cy.samples = samples
    cy.use_adaptive_sampling = True
    cy.use_denoising = True
    cy.use_animated_seed = False
    cy.time_limit = 0
    if samples >= 48:
        # 固定精细模式的采样上限，让易收敛区域提前结束。原景保留作者的光路预算。
        if not original and samples == 48:
            cy.adaptive_min_samples = 6
            cy.adaptive_threshold = .059
            cy.diffuse_bounces = min(2, cy.diffuse_bounces)
            cy.glossy_bounces = min(3, cy.glossy_bounces)
        else:
            cy.adaptive_min_samples = max(12, min(cy.adaptive_min_samples, samples))
            cy.adaptive_threshold = min(cy.adaptive_threshold or .012, .012)
        cy.denoiser = "OPENIMAGEDENOISE"
        cy.denoising_quality = "HIGH"
        cy.denoising_prefilter = "ACCURATE"
        cy.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    if not original:
        cy.caustics_reflective = False
        cy.caustics_refractive = False
        cy.blur_glossy = max(1.22, cy.blur_glossy)
        cy.sample_clamp_indirect = min(cy.sample_clamp_indirect or 3.7, 3.7)
        cy.sample_clamp_direct = min(cy.sample_clamp_direct or 12, 12)
        if scene.render.use_motion_blur:
            scene.render.motion_blur_shutter = min(scene.render.motion_blur_shutter, .38)


def _named(name, terms):
    return any(k in name for k in terms)


def _glass(mat):
    # 单独识别深色封闭车窗。排除与发光分支共享的灯罩、裸金属和真实透射玻璃。
    name = mat.name.casefold()
    if not _named(name, ("玻璃", "glass", "windscreen", "windshield", "车窗")):
        return 0
    tree = mat.node_tree
    if not tree or mat.library or tree.animation_data or not mat.use_nodes:
        return 0
    changed = 0
    for node in tree.nodes:
        if node.type != "BSDF_PRINCIPLED" or node.mute:
            continue
        pins = node.inputs
        if any(pins[k].is_linked for k in ("Base Color", "Metallic", "Roughness", "Transmission Weight",
                                          "Coat Weight", "Coat Roughness", "Emission Strength", "Alpha", "IOR")):
            continue
        r, g, b, _ = pins["Base Color"].default_value
        if any(edge.to_node.type == "ADD_SHADER" for edge in node.outputs[0].links):
            continue
        if not (0 < max(r, g, b) < .1 and b >= r and max(r, g, b) - min(r, g, b) < .035
                and pins["Metallic"].default_value < .1 and .06 < pins["Roughness"].default_value < .28
                and .05 < pins["Coat Weight"].default_value <= .9
                and not pins["Transmission Weight"].default_value and pins["Alpha"].default_value >= .999
                and not pins["Emission Strength"].default_value):
            continue
        # 衬底轻微偏冷，薄清漆避免两层宽亮斑重合。保留入射角响应和原 IOR。
        node["OwlTint"] = True
        pins["Roughness"].default_value = .165
        pins["Coat Weight"].default_value = .085
        pins["Coat Roughness"].default_value = .115
        pins["Base Color"].default_value = (r * .72, g * 1.12, b * 1.36, 1.)
        changed += 1
    return changed


def _wheel_axis(obj):
    """仅处理具有明确旋转轴的轮胎。局部包围盒不随车轮旋转。"""
    size = [abs((obj.bound_box[6][i] - obj.bound_box[0][i]) * obj.scale[i]) for i in range(3)]
    axis = min(range(3), key=size.__getitem__)
    a, b, c = sorted(size)
    if a > 0 and a < .64 * b and b > .94 * c:
        return axis


def _tread(mat, axis, unit, grooves_present):
    """由局部旋转轴构造胎肩、排水沟槽和侧壁同心筋。原模型的接触外径不变。"""
    tree = mat.node_tree
    nodes = tree.nodes
    normal = next(n for n in nodes if n.type == "BSDF_PRINCIPLED").inputs["Normal"]
    if not normal.is_linked or normal.links[0].from_node.type != "BUMP" or nodes.get("Owl Tread"):
        return False
    link = tree.links.new
    def plug(value, pin):
        if isinstance(value, (int, float)):
            pin.default_value = value
        else:
            link(value, pin)
    def calc(op, x, y=0):
        node = nodes.new("ShaderNodeMath")
        node.operation = op
        plug(x, node.inputs[0])
        plug(y, node.inputs[1])
        return node.outputs[0]
    def band(at, center, radius):
        edge = calc("ABSOLUTE", calc("SUBTRACT", at, center))
        return calc("MAXIMUM", 0, calc("SUBTRACT", 1, calc("DIVIDE", edge, radius)))
    split = nodes.new("ShaderNodeSeparateXYZ")
    link(nodes.new("ShaderNodeTexCoord").outputs["Generated"], split.inputs[0])
    coords = [calc("SUBTRACT", pin, .5) for pin in split.outputs]
    width = calc("ABSOLUTE", coords.pop(axis))
    u, v = coords
    radius = calc("SQRT", calc("ADD", calc("MULTIPLY", u, u), calc("MULTIPLY", v, v)))
    angle = calc("ARCTAN2", u, v)
    pitch = calc("ADD", calc("MULTIPLY", angle, 56 / (2 * math.pi)), calc("MULTIPLY", width, 2.8))
    sipes = band(calc("FRACT", pitch), .5, .087)
    grooves = 0 if grooves_present else calc("ADD", band(width, .11, .024), band(width, .31, .022))
    shoulder = calc("MULTIPLY", sipes, calc("MULTIPLY", .67, band(width, .37, .16)))
    crown = calc("MULTIPLY", calc("ADD", grooves, shoulder), band(radius, .5, .038))
    rings = calc("ADD", band(radius, .372, .005), band(radius, .445, .004))
    height = calc("SUBTRACT", calc("MULTIPLY", rings, .22), crown)
    detail = nodes.new("ShaderNodeBump")
    detail.name = "Owl Tread"
    detail.inputs["Strength"].default_value = .72
    detail.inputs["Distance"].default_value = .0026 / unit
    link(normal.links[0].from_socket, detail.inputs["Normal"])
    link(height, detail.inputs["Height"])
    link(detail.outputs["Normal"], normal)
    shader = normal.node
    base = shader.inputs["Base Color"]
    if not base.is_linked:
        # 侧壁防擦圈、低光泽台阶与排水槽具有不同的反射响应。
        relief = calc("ADD", calc("MULTIPLY", band(radius, .401, .033), .22), calc("MULTIPLY", rings, .52))
        wear = calc("ADD", calc("SUBTRACT", 1, calc("MULTIPLY", crown, .52)), relief)
        tone = nodes.new("ShaderNodeVectorMath")
        tone.operation = "SCALE"
        tone.inputs[0].default_value = tuple(base.default_value)[:3]
        link(wear, tone.inputs["Scale"])
        link(tone.outputs[0], base)
        highlight = shader.inputs["Roughness"]
        if highlight.is_linked:
            satin = calc("SUBTRACT", highlight.links[0].from_socket,
                         calc("MULTIPLY", band(radius, .4, .07), .16))
            link(satin, highlight)
    return True


def _machine_edges(obj, unit):
    mesh = obj.data
    if (obj.library or mesh.library or mesh.shape_keys or obj.modifiers or obj.hide_render or
            mesh.animation_data or len(mesh.polygons) > 15000 or len(mesh.materials) != 1 or
            not mesh.materials[0] or obj.is_instancer):
        return False
    name = mesh.materials[0].name.casefold()
    if any(k in obj.name.casefold() for k in ("轮毂螺母", "lug nut", "轮辐", "spoke")):
        name = "steel"
    if not _named(name, ("轮辋", "轮毂", "轮辐", "轴承钢", "紧固件", "铝合金", "喷涂钢板", "alloy", "steel", "rim")):
        return False
    if _named(name, ("glass", "logo", "label", "贴花", "标识", "玻璃", "橡胶", "镜面")):
        return False
    scale = [abs(v) for v in obj.scale]
    if min(scale) < .98 * max(scale) or min(scale) < .0001 or min(obj.dimensions) * unit < .008:
        return False
    bevel = obj.modifiers.new("Owl machined edges", 'BEVEL')
    bevel.limit_method = 'ANGLE'
    bevel.angle_limit = math.radians(38)
    machined = any(k in obj.name.casefold() for k in ("轮辐", "spoke", "夹爪", "lug nut", "轮毂螺母"))
    bevel.width = min((.00155 if machined else .00072) / unit,
                      min(obj.dimensions) * (.06 if machined else .018)) / max(scale)
    bevel.segments = 3
    bevel.use_clamp_overlap = True
    bevel.harden_normals = True
    return True


def _fixture_reflections(scene, unit):
    """同位的条形补光灯与发光灯管只保留一组镜面反射，漫射、照明及原阴影不变。"""
    from mathutils.kdtree import KDTree
    strips, lights = [], []
    for obj in scene.objects:
        if obj.library or obj.parent or obj.constraints:
            continue
        if obj.type == "LIGHT":
            data = obj.data
            if (data.type == "AREA" and data.shape == "RECTANGLE" and obj.visible_glossy and not obj.animation_data and
                    not data.animation_data and max(data.size, data.size_y) >= 4 * min(data.size, data.size_y)):
                lights.append(obj)
        if obj.type != "MESH" or len(obj.data.materials) != 1:
            continue
        mat = obj.data.materials[0]
        if not mat or not mat.node_tree or mat.node_tree.animation_data or not obj.visible_glossy:
            continue
        if not _named(mat.name.lower(), ("灯管", "light strip", "led strip", "fluorescent", "striplight")):
            continue
        if any(n.type == "BSDF_PRINCIPLED" and not n.inputs["Emission Strength"].is_linked
               and n.inputs["Emission Strength"].default_value > 1 for n in mat.node_tree.nodes):
            strips.append(obj)
    if not strips:
        return []
    points = KDTree(len(strips))
    for i, strip in enumerate(strips):
        points.insert(strip.matrix_world.translation, i)
    points.balance()
    pairs = []
    for light in lights:
        _, i, gap = points.find(light.matrix_world.translation)
        if gap * unit > .09 or gap > max(strips[i].dimensions) * .095:
            continue
        pairs.append((light, strips[i]))
    return pairs


def reflect(scene, pairs):
    # 灯管可由动画显隐控制。对应的实体灯管消失时恢复面光源的镜面反射。
    for light, strip in pairs:
        gap = (light.matrix_world.translation - strip.matrix_world.translation).length
        visible = strip.hide_render or gap * scene.unit_settings.scale_length > .09
        if visible != light.visible_glossy:
            light.visible_glossy = visible


def finish(scene, samples):
    unit = max(.0001, scene.unit_settings.scale_length)
    lights = _fixture_reflections(scene, unit)
    wheel_axes = {}
    profiled = set()
    edges = 0
    for obj in scene.objects:
        if obj.type != "MESH":
            continue
        for mat in obj.data.materials:
            if mat and _named(mat.name.casefold(), ("轮胎", "tyre", "tire")):
                axis = _wheel_axis(obj)
                wheel_axes.setdefault(mat, set()).add(axis)
                if axis is not None and 200 < len(obj.data.vertices) <= 30000:
                    # 近冠部存在多个轴向凹槽时保留原有几何轮廓。
                    u, v = (axis+1)%3, (axis+2)%3
                    profile = {}
                    for vert in obj.data.vertices:
                        key = round(vert.co[axis], 5)
                        profile[key] = max(profile.get(key, 0.), math.hypot(vert.co[u], vert.co[v]))
                    levels = [profile[k] for k in sorted(profile)]
                    peak = max(levels)
                    depressed = [r < peak*.991 for r in levels]
                    if sum(a and not b for a,b in zip(depressed,depressed[1:])) >= 3:
                        profiled.add(mat)
        if samples >= 12 and edges < 512:
            edges += int(_machine_edges(obj, unit))
    tires = sum(_tread(m, next(iter(axes)), unit, m in profiled) for m, axes in wheel_axes.items()
                if len(axes) == 1 and None not in axes and m.node_tree and m.node_tree.nodes.get("Owl Surface")
                and not m.library and not m.node_tree.animation_data)
    print("OwlAgent detail", "paired fixtures", len(lights), "tires", tires, "bevels", edges, flush=True)
    return lights


def glazing():
    # 必须在 reduce_masks 读取着色器常量之前修正玻璃，否则修改的只是断开的旧分支。
    print("OwlAgent glazing", sum(_glass(m) for m in bpy.data.materials if m.users), flush=True)
