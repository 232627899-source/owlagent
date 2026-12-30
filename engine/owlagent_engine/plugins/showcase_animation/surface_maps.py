"""工业表面。原始数据图按非颜色读取，金属和橡胶使用零件坐标，静态地面使用米制坐标。"""
from pathlib import Path
import bpy


def _image(images, stem):
    if stem not in images:
        path = Path(__file__).with_name(stem+"_rough_1k.jpg")
        if not path.is_file():
            return None
        img = bpy.data.images.load(str(path), check_existing=False)
        img.colorspace_settings.name = 'Non-Color'
        img.pack()
        images[stem] = img
    return images[stem]


class _Map:
    def __init__(self, tree):
        self.nodes = tree.nodes
        self.link = tree.links.new
        self.n = 0

    def add(self, name):
        n = self.nodes.new("ShaderNode"+name)
        n.location = (-1700+(self.n%6)*245, -1240-(self.n//6)*390)
        self.n += 1
        return n

    def scale(self, plug, op, val=None):
        n = self.add("VectorMath")
        n.operation = op
        self.link(plug, n.inputs[0])
        if val is not None:
            n.inputs[1].default_value = val
        return n.outputs[0]

    def tile(self, image, vector, plane=False):
        n = self.add("TexImage")
        n.image = image
        n.name = "Owl Finish Map"
        n.interpolation = 'Linear'
        n.extension = 'MIRROR'
        if not plane:
            n.projection = 'BOX'
            n.projection_blend = .16
        self.link(vector, n.inputs[0])
        return n.outputs[0]

    def remap(self, value, a, b, c, d):
        n = self.add("MapRange")
        n.clamp = True
        for pin, number in zip(n.inputs[1:5], (a, b, c, d)):
            pin.default_value = number
        self.link(value, n.inputs[0])
        return n.outputs[0]

    def multiply(self, pin, texture, amount):
        n = self.add('MixRGB')
        n.blend_type = 'MULTIPLY'
        n.inputs[0].default_value = amount
        if pin.is_linked:
            self.link(pin.links[0].from_socket, n.inputs[1])
        else:
            n.inputs[1].default_value = pin.default_value
        self.link(texture, n.inputs[2])
        self.link(n.outputs[0], pin)


def _floor(mat, shader, img, unit):
    net = _Map(mat.node_tree)
    origin = net.add("NewGeometry").outputs["Position"]
    uv = net.scale(origin, "MULTIPLY", (unit/4.2, unit/4.2, unit))
    tex = net.tile(img, uv, True)
    # 大块色差和微小磨痕共用贴图，保留工程的基色、清漆和原始凹凸分支。
    value = net.remap(tex, .641, .718, .76, 1.19)
    net.multiply(shader.inputs["Base Color"], value, .52)
    rough = shader.inputs["Roughness"]
    old = rough.links[0].from_socket if rough.is_linked else None
    n = net.add("Math")
    n.operation = "MULTIPLY"
    n.use_clamp = True
    if old is not None:
        net.link(old, n.inputs[0])
    else:
        n.inputs[0].default_value = rough.default_value
    net.link(net.remap(tex, .64, .722, .79, 1.18), n.inputs[1])
    net.link(n.outputs[0], rough)


def _machined(mat, shader, texture, rubber, unit):
    # 只接到本引擎刚刚生成的粗糙度与微法线分支，不替换作者绘制的贴图。
    original = mat.node_tree.nodes.get("Owl Surface")
    if not original or original.type != "TEX_NOISE":
        return False
    targets = [p.to_socket for p in original.outputs["Fac"].links]
    if not targets or not all(p.node.type in {"MAP_RANGE", "BUMP"} for p in targets):
        return False
    net = _Map(mat.node_tree)
    local = net.add('TexCoord').outputs["Object"]
    # 对称折返采样连续的橡胶区，避开材质样本中地砖的拼接缝。
    if rubber:
        uv = net.scale(local, "MULTIPLY", (unit*2.7,)*3)
        uv = net.scale(uv, "FRACTION")
        uv = net.scale(uv, "SUBTRACT", (.5,)*3)
        uv = net.scale(uv, "ABSOLUTE")
        uv = net.scale(uv, "MULTIPLY", (.32,)*3)
        uv = net.scale(uv, "ADD", (.047,.168,.047))
        tex = net.tile(texture, uv)
        variation = net.remap(tex, .67, .816, .03, .97)
    else:
        brushed = any(w in mat.name.casefold() for w in ("拉丝", "brushed", "stainless", "不锈钢"))
        uv = net.scale(local, "MULTIPLY", (.85*unit, 9*unit, 9*unit) if brushed else (2.1*unit,)*3)
        tex = net.tile(texture, uv)
        variation = net.remap(tex, .23, .97, .04, .94)
    for pin in targets:
        if pin.node.type == 'BUMP':
            # 材质库的粗糙度并非高度。金属的高光由粗糙度控制，避免用同一信号反复求导。
            normal = shader.inputs["Normal"]
            if not rubber and normal.is_linked and normal.links[0].from_node == pin.node:
                mat.node_tree.links.remove(normal.links[0])
            continue
        net.link(variation, pin)
    if not rubber and not shader.inputs["Base Color"].is_linked:
        net.multiply(shader.inputs["Base Color"], net.remap(variation, 0, 1, .85, 1.055), .26)
    return True


def _machining_bands(tree, uv_node, shader, axis, hub):
    """回转件使用零件自身的等距半径控制精车面和外沿，不生成新的结构或商标。"""
    net = _Map(tree)
    uv = net.scale(uv_node, "SUBTRACT", (.5,)*3)
    radial = net.scale(uv, "MULTIPLY", tuple(0 if i == axis else 2 for i in range(3)))
    radius = net.add("VectorMath")
    radius.operation = 'LENGTH'
    net.link(radial, radius.inputs[0])
    def calc(op, a, b):
        n = net.add("Math")
        n.operation = op
        net.link(a, n.inputs[0])
        if isinstance(b, (int, float)):
            n.inputs[1].default_value = b
        else:
            net.link(b, n.inputs[1])
        return n.outputs[0]
    length = radius.outputs["Value"]
    if hub:
        # 螺母内侧的精车环带。仅改变表层粗糙度和色调。
        band = calc("ABSOLUTE", calc("SUBTRACT", length, .41), 0)
        finish = net.remap(band, .009, .029, 1., 0.)
        tone = net.remap(finish, 0, 1, 1., 1.73)
        net.multiply(shader.inputs["Base Color"], tone, .87)
    else:
        # 制动盘工作环整圈方向一致，避免使用细密的硬边条纹引入摩尔纹。
        zone = calc("MULTIPLY", net.remap(length, .61, .67, 0., 1.),
                    net.remap(length, .95, .985, 1., 0.))
        line = calc("SINE", calc("MULTIPLY", length, 102.), 0)
        finish = calc("MULTIPLY", zone, net.remap(line, -1., 1., .46, .86))
    rough = shader.inputs["Roughness"]
    if rough.is_linked:
        multiplier = net.remap(finish, 0., 1., 1., .58 if hub else .75)
        net.link(calc("MULTIPLY", rough.links[0].from_socket, multiplier), rough)


def apply(scene, samples):
    if samples < 12:
        return
    print("OwlAgent glazing seals",sum(_seals(mat) for mat in bpy.data.materials if mat.users),flush=True)
    images = {}
    counts = [0, 0, 0]
    unit = max(.0001, scene.unit_settings.scale_length)
    floors = set()
    wheels = {}
    for obj in scene.objects:
        if obj.type == 'MESH' and obj.active_material:
            name = obj.active_material.name.casefold()
            if any(s in name for s in ("轮毂中心", "wheel hub", "制动盘", "brake disc")):
                dims = [abs(a-b) for a,b in zip(obj.bound_box[0], obj.bound_box[6])]
                x,y,z = sorted(dims)
                axis = dims.index(x) if 0 < x < y*.5 and y > .99*z else None
                wheels.setdefault(obj.active_material,set()).add(axis)
        if obj.type == 'MESH' and not obj.parent and not obj.constraints and not obj.animation_data:
            if obj.active_material and obj.dimensions.z*unit < .6 and min(obj.dimensions[:2])*unit > 1:
                floors.add(obj.active_material)
    for mat in bpy.data.materials:
        tree = mat.node_tree
        if mat.library or not mat.users or not mat.use_nodes or not tree or tree.animation_data:
            continue
        name = mat.name.casefold()
        if any(w in name for w in ("贴花", "标线", "铭牌", "logo", "decal", "lens", "镜面")):
            continue
        if any(n.type == "TEX_IMAGE" for n in tree.nodes):
            continue
        bsdf = [n for n in tree.nodes if n.type == "BSDF_PRINCIPLED" and not n.mute]
        if len(bsdf) != 1:
            continue
        shader = bsdf[0]
        if mat in floors and any(w in name for w in ("环氧地", "混凝土地", "concrete floor", "epoxy floor")):
            image = _image(images, 'smooth_concrete_floor')
            if image and not any(n.type == 'GROUP' for n in tree.nodes):
                _floor(mat, shader, image, unit)
                counts[2] += 1
            continue
        if not tree.nodes.get("Owl Surface"):
            continue
        rubber = any(w in name for w in ("轮胎", "tyre", "tire", "橡胶", "rubber"))
        if not rubber and not any(w in name for w in ("steel", "aluminium", "aluminum", "brushed", "metal",
                                                      "钢", "铝", "轮辋", "制动盘", "轮毂", "wheel hub", "brake disc", "拉丝")):
            continue
        image = _image(images, 'rubber_tiles' if rubber else 'metal_plate_02')
        if image and _machined(mat, shader, image, rubber, unit):
            counts[int(rubber)] += 1
            axes = wheels.get(mat)
            if axes and len(axes) == 1 and None not in axes:
                uv_node = _Map(tree).add("TexCoord").outputs["Generated"]
                _machining_bands(tree, uv_node, shader, next(iter(axes)),
                                 "轮毂中心" in name or "wheel hub" in name)
    print("OwlAgent maps metal rubber ground", *counts, flush=True)


def _seals(mat):
    """沿程序材质中已有的三条等宽车门接缝，在侧窗上延续中柱和压边。"""
    tree = mat.node_tree
    if not tree or mat.library or tree.animation_data:
        return False
    picks = [n for n in tree.nodes if n.type == 'MIX' and n.label.startswith("Owl Tint ")]
    if not picks or tree.nodes.get("Owl Glazing Seal"):
        return False
    groups = {}
    for test in tree.nodes:
        if (test.type != 'MATH' or test.operation != 'LESS_THAN' or test.inputs[1].is_linked
                or not test.inputs[0].is_linked):
            continue
        size = test.inputs[1].default_value
        if not 0 < size < .012:
            continue
        ab = test.inputs[0].links[0].from_node
        if ab.type != 'MATH' or ab.operation != 'ABSOLUTE' or not ab.inputs[0].is_linked:
            continue
        delta = ab.inputs[0].links[0].from_node
        if delta.type != 'MATH' or delta.operation != 'SUBTRACT' or delta.inputs[1].is_linked or not delta.inputs[0].is_linked:
            continue
        coord = delta.inputs[0].links[0].from_socket
        if coord.node.type != 'SEPXYZ' or coord.name not in ('X','Y') or not coord.node.inputs[0].is_linked:
            continue
        source = coord.node.inputs[0].links[0].from_socket
        if source.node.type == 'TEX_COORD' and source.name == 'Object':
            groups.setdefault((coord, size), []).append((delta.inputs[1].default_value, ab.outputs[0]))
    candidates = [(a, w, sorted(rows, key=lambda row: row[0])) for (a,w), rows in groups.items() if len(rows)==3]
    if len(candidates)!=1:
        return False
    coord, width, rows = candidates[0]
    pitch = rows[2][0]-rows[0][0]
    if not width*150 < pitch < width*2600 or not .35 < (rows[1][0]-rows[0][0])/pitch < .65:
        return False
    net = _Map(tree)
    def calc(op, x, y=0.):
        n=net.add("Math")
        n.operation=op
        net.link(x,n.inputs[0])
        if isinstance(y, (float, int)):
            n.inputs[1].default_value=y
        else:
            net.link(y,n.inputs[1])
        return n.outputs[0]
    tr = net.add('VectorTransform')
    tr.vector_type='NORMAL'
    tr.convert_from, tr.convert_to='WORLD','OBJECT'
    net.link(net.add('NewGeometry').outputs["True Normal"],tr.inputs[0])
    separate = net.add('SeparateXYZ')
    net.link(tr.outputs[0],separate.inputs[0])
    facing = calc('ABSOLUTE', separate.outputs['X' if coord.name=='Y' else 'Y'])
    side = net.remap(facing,.50,.72,0,1)
    # 中柱底层为低反射饰板，两侧为窄胶条，边界宽度与门缝的间距成比例。
    pillar = net.remap(rows[1][1],pitch*.017,pitch*.021,1,0)
    edges = calc('MINIMUM',rows[0][1],rows[2][1])
    mask = calc('MULTIPLY',side,calc('MAXIMUM',pillar,net.remap(edges,pitch*.006,pitch*.009,1,0)))
    mask.node.name="Owl Glazing Seal"
    for node in picks:
        prop = node.label.removeprefix("Owl Tint ")
        pin = next((s for s in node.inputs if s.name=="B" and s.enabled),None)
        if not pin or pin.is_linked:
            continue
        if prop=='Base Color':
            band = net.add('MixRGB')
            band.inputs[1].default_value=pin.default_value
            band.inputs[2].default_value=(.011,.012,.014,1)
            net.link(mask,band.inputs[0])
            net.link(band.outputs[0],pin)
        elif prop in ('Coat Weight','Roughness','Coat Roughness'):
            final = .025 if prop=='Coat Weight' else .42
            net.link(net.remap(mask,0,1,pin.default_value,final),pin)
    return True
