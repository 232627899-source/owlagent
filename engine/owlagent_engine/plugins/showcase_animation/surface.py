"""Blender 生成场景前按需加载。只细化明确可辨认的材质，不替换原有贴图和动画。"""
import bpy
from bpy.app.handlers import persistent


def surface(mat):
    if not mat.use_nodes or mat.library or not mat.node_tree or mat.node_tree.animation_data:
        return None
    nodes = mat.node_tree.nodes
    if nodes.get("Owl Surface"):
        return None
    shaders = [n for n in nodes if n.type == "BSDF_PRINCIPLED"]
    if len(shaders) != 1:
        return None
    bsdf = shaders[0]
    rough = bsdf.inputs.get("Roughness")
    if rough is None or rough.is_linked:
        return None
    for name, minimum in (("Transmission Weight", .02), ("Emission Strength", .01)):
        socket = bsdf.inputs.get(name)
        if socket and (socket.is_linked or socket.default_value > minimum):
            return None
    if bsdf.inputs["Alpha"].is_linked or bsdf.inputs["Alpha"].default_value < .999:
        return None
    name = mat.name.lower()
    if any(k in name for k in ("glass", "mirror", "screen", "chrome", "lens", "镜", "玻璃", "显示", "灯", "发光", "透光")):
        return None
    metal = bsdf.inputs["Metallic"]
    # 物体坐标随零件移动。设定起伏的尺度、中心粗糙度下限、波动幅度和拉丝方向性。
    if any(k in name for k in ("地面", "地坪", "水泥", "混凝土", "墙", "floor", "concrete", "plaster")):
        params = (6, .32, .09, 0)
    elif any(k in name for k in ("拉丝", "不锈钢", "brushed", "stainless")):
        params = (52, .25, .055, .38)
    elif any(k in name for k in ("轮胎", "橡胶", "rubber", "tire", "tyre", "木托", "wood")):
        params = (35, .5, .06, 0)
    elif any(k in name for k in ("paint", "powder coat", "喷涂", "喷塑", "烤漆", "机壳", "涂层")):
        params = (38, .24, .038, 0)
    elif not metal.is_linked and metal.default_value >= .65 and rough.default_value >= .1:
        params = (24, .19, .045, 0)
    else:
        return None
    # 不在带色标、铭牌或覆膜的零件上叠加表面起伏。保留现有法线和凹凸贴图。
    if any(k in name for k in ("logo", "label", "decal", "铭牌", "贴花", "标识")):
        return None
    frequency, floor, spread, anisotropy = params
    center = max(rough.default_value, floor)
    coords = nodes.new("ShaderNodeTexCoord")
    noise = nodes.new("ShaderNodeTexNoise")
    noise.name = "Owl Surface"
    remap = nodes.new("ShaderNodeMapRange")
    x, y = bsdf.location
    coords.location, noise.location, remap.location = (x - 730, y - 350), (x - 510, y - 350), (x - 270, y - 350)
    unit = max(.0001, bpy.context.scene.unit_settings.scale_length)
    noise.inputs["Scale"].default_value = frequency * unit
    noise.inputs["Detail"].default_value = 2
    remap.inputs["To Min"].default_value = max(.04, center - spread)
    remap.inputs["To Max"].default_value = min(1, center + spread)
    link = mat.node_tree.links.new
    vector = coords.outputs["Object"]
    if anisotropy:
        # 零件局部坐标控制纹路方向，避免移动时拉丝在表面滑动。
        grain = nodes.new("ShaderNodeVectorMath")
        grain.operation = "MULTIPLY"
        grain.location = x - 740, y - 600
        grain.inputs[1].default_value = (.16, 1., 1.)
        link(vector, grain.inputs[0])
        vector = grain.outputs[0]
    if frequency == 38:
        coat = bsdf.inputs.get("Coat Weight")
        gloss = bsdf.inputs.get("Coat Roughness")
        if coat and gloss and not (coat.is_linked or gloss.is_linked or coat.default_value):
            coat.default_value = .15
            gloss.default_value = min(.38, center * .76)
    link(vector, noise.inputs["Vector"])
    link(noise.outputs["Fac"], remap.inputs["Value"])
    link(remap.outputs["Result"], rough)
    normal = bsdf.inputs.get("Normal")
    if normal and not normal.is_linked:
        bump = nodes.new("ShaderNodeBump")
        bump.location = (x - 270, y - 610)
        # 环氧地坪、橡胶、烤漆及机加工金属分别取亚毫米或微米级纹理。
        bump.inputs["Distance"].default_value = {6: .00065, 35: .0003, 38: .00009}.get(frequency, .00006) / unit
        bump.inputs["Strength"].default_value = .38
        link(noise.outputs["Fac"], bump.inputs["Height"])
        link(bump.outputs["Normal"], normal)
    socket = bsdf.inputs.get("Anisotropic IOR Level")
    if anisotropy and socket and not socket.is_linked and not socket.default_value:
        socket.default_value = anisotropy
    return mat.name



def _binary_mask(socket, memo):
    """只接受由比较节点组成的 0/1 遮罩。灰度、渐变和不明输入保持原样。"""
    if not socket.is_linked:
        return socket.default_value in (0.0, 1.0)
    node = socket.links[0].from_node
    if node in memo:
        return memo[node]
    memo[node] = False
    if node.type != "MATH" or node.mute:
        return False
    op = node.operation
    result = op in ("GREATER_THAN", "LESS_THAN", "COMPARE") or (
        (op in ("MULTIPLY", "MAXIMUM", "MINIMUM") or
         (op == "SUBTRACT" and not node.inputs[0].is_linked and node.inputs[0].default_value == 1))
        and all(_binary_mask(pin, memo) for pin in node.inputs[:2]))
    memo[node] = result
    return result


def reduce_masks(mat):
    """二值分区选择不同的常量参数时，先选参数再着色，避免 Cycles 截去过多的闭包。"""
    tree = mat.node_tree
    if tree is None or mat.library or tree.animation_data:
        return 0
    if sum(n.type == "BSDF_PRINCIPLED" for n in tree.nodes) < 6:
        return 0
    generated = set()
    memo = {}
    count = 0
    for mix in list(tree.nodes):
        if mix.type != "MIX_SHADER" or mix.mute or not mix.outputs[0].is_linked:
            continue
        fac, a, b = mix.inputs[:3]
        if not (fac.is_linked and a.is_linked and b.is_linked and _binary_mask(fac, memo)):
            continue
        left = a.links[0].from_node
        right = b.links[0].from_node
        if left.type != "BSDF_PRINCIPLED" or right.type != left.type or left.mute or right.mute:
            continue
        if len(left.outputs[0].links) != 1 or left.distribution != right.distribution or left.subsurface_method != right.subsurface_method:
            continue
        changes = []
        for x, y in zip(left.inputs, right.inputs):
            if y.is_linked or (x.is_linked and x.links[0].from_node not in generated):
                break
            if not x.is_linked and (tuple(x.default_value) == tuple(y.default_value) if x.type in ("RGBA", "VECTOR") else x.default_value == y.default_value):
                continue
            if x.type not in ("RGBA", "VALUE"):
                break
            changes.append((x, y))
        else:
            for i, (x, y) in enumerate(changes):
                selector = tree.nodes.new("ShaderNodeMix")
                selector.data_type = "RGBA" if x.type == "RGBA" else "FLOAT"
                selector.label = ("Owl Tint " if right.get("OwlTint") else "") + x.name
                selector.location = (left.location.x - 210 * (count + 1), left.location.y - 210 * i)
                generated.add(selector)
                first, second = [pin for pin in selector.inputs if pin.type == x.type and pin.name in ("A", "B") and pin.enabled]
                tree.links.new(fac.links[0].from_socket, selector.inputs[0])
                if x.is_linked:
                    tree.links.new(x.links[0].from_socket, first)
                else:
                    first.default_value = x.default_value
                second.default_value = y.default_value
                tree.links.new(next(pin for pin in selector.outputs if pin.enabled), x)
            tree.links.remove(a.links[0])
            for target in list(mix.outputs[0].links):
                tree.links.new(left.outputs[0], target.to_socket)
            count += 1
    return count


def refine(scene):
    scene.render.engine = "CYCLES"
    cy = scene.cycles
    cy.use_denoising = True
    cy.max_bounces = max(8, cy.max_bounces)
    cy.glossy_bounces = max(4, cy.glossy_bounces)
    cy.transmission_bounces = max(6, cy.transmission_bounces)
    cy.samples = max(48, cy.samples)
    if cy.sample_clamp_indirect == 0:
        cy.sample_clamp_indirect = 10
    print("OwlAgent binary masks", sum(reduce_masks(mat) for mat in bpy.data.materials), flush=True)
    changed = [value for mat in bpy.data.materials if (value := surface(mat))]
    print("OwlAgent Cycles surfaces", len(changed), "samples", cy.samples, flush=True)


@persistent
def before_save(_):
    refine(bpy.context.scene)


if __name__ == "__main__":
    bpy.app.handlers.save_pre.append(before_save)
