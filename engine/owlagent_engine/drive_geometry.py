"""四轮与六轮搬运车展示件。轮胎以轴心为原点，X 向外，Y 向上，所有长度沿用原模型单位。"""
from collections import defaultdict
from math import pi

import numpy as np

_PBR = {
    "Tire": ((.016, .019, .024), .00, .65),
    "Sidewall": ((.030, .035, .043), .00, .52),
    "Recess": ((.008, .012, .018), .14, .52),
    "Seal": ((.031, .045, .059), .15, .60),
    "Hub": ((.18, .22, .28), .76, .32),
    "Rim": ((.64, .70, .76), .89, .24),
    "Satin": ((.37, .44, .51), .78, .30),
    "Graphite": ((.069, .094, .122), .61, .34),
    "Enamel": ((.68, .73, .79), .22, .30),
    "Coating": ((.48, .56, .63), .38, .34),
    "Marker": ((.98, .42, .035), .26, .33),
}


def _unit(a):
    return a / np.linalg.norm(a, axis=-1, keepdims=True).clip(1e-10)


def _material(materials, key):
    label = "Drive / " + key
    rgb, metal, rough = _PBR[key]
    pbr = dict(baseColorFactor=[*rgb, 1], metallicFactor=metal, roughnessFactor=rough)
    for i,item in enumerate(materials):
        if item.get("name")==label and item.get("pbrMetallicRoughness")==pbr:
            return i
    materials.append(dict(name=label, pbrMetallicRoughness=pbr))
    return len(materials)-1


def dress_drive(tire, materials, body_materials):
    """整套舵轮被误并进同一层白色车身漆时才分材质。独立白色轮胎、贴花和原贴图不变。"""
    if tire.kingpin is None or len(tire.rollers)<2 or not tire.carrier:
        return False
    index = tire.rollers[0].material
    if index is None or index not in body_materials:
        return False
    m = materials[index]
    pbr = m.get("pbrMetallicRoughness",{})
    rgb = pbr.get("baseColorFactor",[])[:3]
    if (not any(word in m.get("name","").lower() for word in ("外壳","机壳","车身","body paint","housing","shell"))
            or len(rgb)!=3 or min(rgb)<.56 or max(rgb)-min(rgb)>.08 or pbr.get("metallicFactor",1.)>.2
            or m.get("alphaMode","OPAQUE")!="OPAQUE" or "emissiveFactor" in m
            or set(m.get("extensions",{}))-{"KHR_materials_clearcoat","KHR_materials_specular"}
            or any("Texture" in k for data in (m,pbr,*m.get("extensions",{}).values()) for k in data)
            or any(p.material!=index or set(p.arrays)-{"POSITION","NORMAL"} for p in tire.rollers+tire.carrier)):
        return False
    r = tire.radius
    for p in tire.rollers:
        reach = np.linalg.norm(p.xyz[:,1:]-tire.center[1:],axis=1).max()
        finish = "Tire" if reach>.88*r else "Rim" if np.ptp(p.xyz,axis=0).max()<.25*r else "Hub"
        p.material = _material(materials,finish)
    for p in tire.carrier:
        p.material = _material(materials,"Satin" if np.ptp(p.xyz,axis=0).max()<.23*r else "Graphite")
    return True


class _Mesh:
    def __init__(self):
        self.groups = defaultdict(list)

    def add(self, material, v, normals, indices):
        self.groups[material].append((v.reshape(-1, 3), normals.reshape(-1, 3), indices.reshape(-1, 3)))

    def parts(self, materials):
        for key, groups in self.groups.items():
            index = _material(materials, key)
            points, normals, indices = zip(*groups)
            starts = np.cumsum([0, *(len(a) for a in points[:-1])])
            yield {"POSITION": np.concatenate(points), "NORMAL": np.concatenate(normals)}, np.concatenate(
                [f + start for f, start in zip(indices, starts)]), index

    def rings(self, material, grid, normals=None):
        a = np.arange(grid.shape[0]*grid.shape[1]).reshape(grid.shape[:2])
        b = np.roll(a, -1, axis=1)
        triangles = np.stack([a[:-1], b[:-1], a[1:], a[1:], b[:-1], b[1:]], -1)
        if normals is None:
            along = _unit(np.diff(grid, axis=0))
            tangent = np.roll(grid, -1, axis=1) - np.roll(grid, 1, axis=1)
            normals = _unit(np.cross(tangent, np.vstack((along[:1], along)) + np.vstack((along, along[-1:]))))
        self.add(material, grid, normals, triangles)

    def revolve(self, name, profile, steps=72, origin=(0., 0., 0.), direction=1):
        x, r = np.array(profile).T[:, :, None]
        t = np.arange(steps) * 2*pi / steps
        grid = np.stack([x + 0*t, r*np.cos(t), r*np.sin(t)], -1)
        grid *= np.array([direction, 1, direction])
        self.rings(name, grid + origin)

    def under_bolt(self, origin, r):
        """下护板的垫圈、六角沉头和内孔，沿 -Y 轴安装。"""
        for name, profile, sides in (
            ("Recess", [(-.04,.065), (.006,.065), (.012,.054), (.012,.001)], 24),
            ("Satin", [(.011,.047), (.026,.047), (.031,.04), (.031,.022)], 6),
            ("Graphite", [(.029,.025), (.032,.021), (.032,.001)], 6),
        ):
            z, radius = np.array(profile).T[:, :, None] * r
            t = np.arange(sides) * 2*pi / sides
            self.rings(name, origin + np.stack([radius*np.cos(t), -z + 0*t, radius*np.sin(t)], -1))

    def block(self, name, center, dimensions, edge):
        """带切线连续圆角的机加工面板。"""
        size = np.array(dimensions) * .5
        edge = min(edge, min(size)*.89)
        half = size - edge
        for k in range(3):
            u, v = (k+1) % 3, (k+2) % 3
            coords = lambda i: [-size[i], -half[i], half[i], size[i]]
            for side in (-1, 1):
                cube = np.zeros((4, 4, 3))
                cube[:, :, k] = side*size[k]
                cube[:, :, u], cube[:, :, v] = np.meshgrid(coords(u), coords(v))
                core = cube.clip(-half, half)
                normal = _unit(cube-core)
                a = np.arange(16).reshape(4, 4)[:-1, :-1]
                faces = a[:, :, None] + np.array([0, 1, 4, 4, 1, 5])
                self.add(name, center + core + edge*normal, normal, faces if side > 0 else faces[:, :, ::-1])


def tire(mesh, radius, width):
    """分段胎块含错位斜槽、周向排水槽和肩部倒圆。纹路随轮轴运动。"""
    # 双向斜纹在胎冠处错开，齿根和胎肩有倒角，外沿接地半径保持一致。
    x = np.array([-1, -.99, -.955, -.882, -.80, -.72, -.52, -.47, -.455, -.41, -.396, -.36, -.13, -.07, -.04, 0])
    x = np.r_[x, -x[-2::-1]][:, None]
    u = abs(x)
    base = np.interp(u, [0, .36, .396, .41, .455, .47, .52, .72, .8, .882, .955, .99, 1],
                     [1, .999, .996, .972, .972, .996, .998, .995, .992, .983, .95, .902, .842])
    sectors = 40
    phase = np.array([0, .04, .064, .091, .52, .908, .937, .957])
    tooth = (np.arange(sectors)[:, None]+phase).ravel()
    groove = np.tile([.031, .031, .006, 0, 0, 0, .006, .031], sectors)
    phase_shift = .44*u + .23*np.clip(x/.10, -1, 1)
    angle = 2*pi*(tooth+phase_shift)/sectors
    depth = np.interp(u, [0, .04, .13, .8, .99], [0, 0, 1, 1, 0])
    r = radius*(base - groove*depth)
    grid = np.stack([x*(width/2)+angle*0, r*np.cos(angle), r*np.sin(angle)], -1)
    mesh.rings("Tire", grid)
    for side in (-1, 1):
        def band(material, points):
            mesh.revolve(material, [(a*width, b*radius) for a, b in points], 160, direction=side)
        band("Sidewall", [(.50, .842), (.506, .80), (.498, .76), (.487, .724),
                          (.48, .665), (.461, .612), (.42, .597), (.35, .59)])
        for h in (.79, .72, .675):
            a = .498 if h > .77 else .484 if h > .70 else .479
            band("Tire", [(a-.006, h+.009), (a+.006, h+.006), (a+.009, h), (a+.006, h-.006), (a-.006, h-.009)])


def wheel(radius, width):
    mesh = _Mesh()
    tire(mesh, radius, width)

    def hub(name, profile, steps=104, cy=0., cz=0.):
        mesh.revolve(name, [(a*width, b*radius) for a, b in profile], steps, (0, cy*radius, cz*radius))

    hub("Graphite", [(-.43, .001), (-.43, .52), (-.415, .595), (-.36, .615), (.4, .615), (.43, .578)])
    hub("Rim", [(.35, .595), (.408, .628), (.467, .644), (.495, .638), (.502, .618),
                (.498, .597), (.474, .578), (.405, .551), (.371, .525)])
    hub("Recess", [(.394, .55), (.315, .53), (.313, .001)])
    hub("Hub", [(.31, .49), (.343, .483), (.349, .473), (.351, .414), (.43, .36),
                (.452, .334), (.452, .228), (.438, .209)])
    hub("Satin", [(.425, .224), (.451, .216), (.47, .197), (.478, .18), (.478, .142)])
    hub("Graphite", [(.463, .15), (.492, .145), (.505, .12), (.507, .001)])
    # 周围的通风孔，六角沉头及单一相位标记。非对称标记可看出实际转动方向。
    for angle in np.arange(12) * pi/6:
        cy, cz = np.cos(angle), np.sin(angle)
        hub("Recess", [(.35, .041), (.364, .036), (.364, .001)], 20, cy*.439, cz*.439)
    for angle in np.arange(6) * pi/3 + pi/12:
        cy, cz = .28*np.cos(angle), .28*np.sin(angle)
        hub("Recess", [(.45, .056), (.461, .05), (.461, .03)], 24, cy, cz)
        hub("Rim", [(.452, .04), (.478, .04), (.48, .032), (.48, .02)], 12, cy, cz)
        hub("Recess", [(.479, .023), (.482, .021), (.482, .001)], 6, cy, cz)
    # 气门和琥珀色轮位标记只出现在外侧，避免左右轮镜像时出现两份。
    hub("Seal", [(.391, .027), (.493, .026), (.504, .021), (.504, .001)], 24, -.53, 0)
    hub("Satin", [(.496, .019), (.512, .019), (.515, .012), (.515, .001)], 12, -.53, 0)
    hub("Marker", [(.488, .027), (.506, .025), (.507, .001)], 24, .61, 0)
    # 制动盘与轮圈同速，卡钳只跟随转向节。
    mesh.revolve("Satin", [(-.5*width+a*radius,b*radius) for a,b in
                            ((-.065,.265),(-.065,.392),(-.052,.408),(-.018,.408),(-.01,.39),(-.01,.245))],80)
    return mesh


def chassis(size, edge, cut, axles):
    """按车壳截面接缝生成底部过渡、轮拱、承力梁、独立轮轴、护板和检修盖。"""
    w, _, length, track, axle, r, thick = size
    mesh = _Mesh()
    t = np.arange(192)*2*pi/192
    polar = np.arctan2(edge[:, 2], edge[:, 0])
    radial = np.hypot(edge[:, 0], edge[:, 2])
    # 同一方向有内外两层时取外轮廓。
    buckets = np.round(polar*192/(2*pi)).astype(int) % 192
    envelope = np.zeros(192)
    np.maximum.at(envelope, buckets, radial)
    pos = np.flatnonzero(envelope)
    ring = np.interp(t, t[pos], envelope[pos], period=2*pi)
    ring = np.median([np.roll(ring, i) for i in range(-2, 3)], axis=0)
    def skirt(name, profile):
        d = np.array([(ring - inset*r) * np.ones_like(t) for inset, _ in profile])
        y = np.array([cut - below*r for _, below in profile])[:, None] + t*0
        mesh.rings(name, np.stack([d*np.cos(t), y, d*np.sin(t)], -1))
    skirt("Seal", [(.106, -.009), (.015, -.001), (.001, .006), (.004, .024), (.024, .04)])
    skirt("Graphite", [(.024, .034), (.012, .049), (.014, .082), (.04, .102), (.09, .119),
                       (.15, .12), (.22, .12)])
    # 从外缘过渡到承力底板，底面封闭，不让轮拱露出原始三角面。
    scale = (ring - .22*r)[:, None] * np.array([1., .006])
    mesh.rings("Graphite", np.stack([scale.T*np.cos(t), np.full_like(scale.T, cut-.12*r), scale.T*np.sin(t)], -1))
    inset = track - thick*.5
    # 留出最大 32 度转向时内侧胎肩扫过的空间。
    core = inset - .72*r
    y0 = .62*r
    y1 = cut - .09*r
    mesh.block("Graphite", (0, (y0+y1)/2, 0), (2*core, y1-y0, length*.87), r*.15)
    # 两侧下裙板止于轮拱之前。
    middle = axle - 1.19*r
    side = min(w*.48, track+.18*thick)
    for sign in (-1, 1):
        if 0 not in axles and middle > .13*r:
            mesh.block("Enamel", (sign*(core+side)*.5, (y0+y1)*.5, 0),
                       (side-core+.06*r, y1-y0, 2*middle), .083*r)
            mesh.block("Seal", (sign*(side+.027*r), y0+.18*r, 0), (.03*r, .14*r, 1.68*middle), .01*r)
            mesh.block("Marker", (sign*(side+.043*r), y0+.18*r, middle*.56),
                       (.012*r, .085*r, .28*middle), .005*r)
            if middle > .72*r:
                # 检修盖嵌入的拉手和电源接口，内侧止于盖板，外沿不突出轮胎侧面。
                sx = sign * (side + .03*r)
                port = (sx, y0 + .99*r, -middle*.51)
                mesh.revolve("Graphite", [(-.01*r,.184*r),(.031*r,.178*r),(.045*r,.155*r),(.045*r,.001*r)], 48, port, sign)
                mesh.revolve("Satin", [(.044*r,.136*r),(.061*r,.131*r),(.063*r,.116*r),(.041*r,.113*r)], 48, port, sign)
                for i in (-1,1):
                    mesh.revolve("Marker", [(.046*r,.025*r),(.053*r,.024*r),(.053*r,.001*r)], 16,
                                 (sx, port[1], port[2]+i*.054*r), sign)
                mesh.block("Recess", (sign*(side+.039*r), y0+1.005*r, .13*middle), (.035*r,.177*r,.63*middle), .014*r)
                mesh.block("Hub", (sign*(side+.061*r), y0+1.052*r, .13*middle), (.048*r,.062*r,.56*middle), .018*r)
            for end in (-1, 1):
                for h in (y0+.45*r, y1-.21*r):
                    mesh.revolve("Graphite", [(-.02*r,.045*r),(.008*r,.039*r),(.008*r,.001*r)], 8,
                                 (sign*(side+.03*r),h,end*middle*.8),sign)
        # 内侧纵梁，电池舱盖以及下方防撞条
        mesh.block("Satin", (sign*core*.88, .58*r, 0), (.18*core, .19*r, .78*length), .04*r)
        mesh.block("Seal", (sign*core*.88, .481*r, 0), (.11*core, .046*r, .72*length), .018*r)
        for end in axles:
            z = end*axle
            # 悬挂支座、上下限位及可拆卸盖板
            mesh.block("Hub", (sign*(core+.133*r),1.923*r,z),(.493*r,.153*r,.49*r),.031*r)
            mesh.block("Graphite", (sign*(core+.113*r),.88*r,z),(.43*r,.23*r,.49*r),.032*r)
            for dz in (-.195,.195):
                mesh.revolve("Satin", [(-.018*r,.053*r),(.019*r,.05*r),(.02*r,0)], 6,
                             (sign*(core+.33*r),.88*r,z+dz*r),sign)
            # 外圈弧形轮眉，实际间隙不小于滚动半径的 6%。
            arc = np.linspace(-.04, pi+.04, 55)
            path = np.array([(core,1.07*r), (side-.06*r,1.07*r), (side,1.084*r), (side,1.119*r),
                             (side-.04*r,1.13*r), (core,1.13*r), (core,1.07*r)])
            path[:,1] += .055*r
            x, radial = path.T[:, :, None]
            section = np.stack([sign*x+arc*0, r+radial*np.sin(arc), z+radial*np.cos(arc)], -1)
            if 0 in axles:
                section[...,2] = z + np.clip(section[...,2]-z,-.498*axle,.498*axle)
            # 开口曲面，沿轮眉截面闭合而非封堵下半轮。
            arc_grid = section[:-1].swapaxes(0, 1)
            mesh.rings("Graphite", arc_grid if sign < 0 else arc_grid[::-1])
    mesh.block("Seal", (0,.601*r,0), (core*1.45,.084*r,length*.66), r*.036)
    mesh.block("Hub", (0,.555*r,0), (core*1.39,.051*r,length*.64), r*.021)
    for i in range(-3,4):
        mesh.block("Graphite", (0,.515*r,i*.065*length), (core*.9,.039*r,.021*length), r*.016)
    for end in (-1, 1):
        # 前后端防撞包角、底部检修口
        offset = .447*length
        # 在轮胎最大扫掠范围外连接端梁和轮眉，封闭轮眉前端露出的横截面。
        plate_z = end*(axle+1.147*r)
        for sign in (-1,1):
            mesh.block("Graphite",(sign*(core+side)*.5,.976*r,plate_z),
                       (side-core+.03*r,.198*r,.068*r),.024*r)
            mesh.block("Hub",(sign*(core+.09*r),.898*r,plate_z),
                       (.208*r,.18*r,.084*r),.024*r)
            mesh.revolve("Satin",[(-.01*r,.03*r),(.01*r,.029*r),(.013*r,.001*r)],6,
                         (sign*(side+.013*r),.987*r,plate_z),sign)
        # 端梁到护板中间留出进风口，避免与车轮运动范围相交。
        gap = abs(plate_z)-offset
        if gap>.11*r:
            mesh.block("Graphite",(0,.95*r,end*(offset+gap/2)),(2*core,.26*r,gap+.04*r),.036*r)
            mesh.block("Seal",(0,.925*r,plate_z),(2*core,.221*r,.104*r),.024*r)
        mesh.block("Coating", (0, (.79*r+y1)*.5, end*(offset-.09*r)),
                   (core*2.02, y1-.79*r, .37*r), .092*r)
        mesh.block("Seal", (0, .854*r, end*(offset+.044*r)), (core*2.04, .34*r, .182*r), .067*r)
        for sign in (-1, 1):
            mesh.block("Graphite", (sign*.72*core, 1.4*r, end*(offset+.102*r)), (.26*core,.24*r,.049*r), .021*r)
            mesh.block("Marker", (sign*.72*core, 1.4*r, end*(offset+.129*r)), (.186*core,.084*r,.016*r), .006*r)
        mesh.block("Recess", (0,1.39*r,end*(offset+.098*r)), (core*.97,.49*r,.073*r), .032*r)
        for k in range(4):
            mesh.block("Hub", (0, (1.23+.108*k)*r, end*(offset+.136*r)),
                       (.86*core,.046*r,.036*r), .013*r)
        for sign in (-1, 1):
            for i in range(4):
                mesh.under_bolt((sign*core*.604,.529*r,end*(i+.4)*.075*length), r)
            # 纵梁与端梁之间的螺栓座。横向筋留在检修盖之外。
            mesh.block("Hub", (sign*.8*core, .605*r, end*.384*length),
                       (.25*core, .151*r, .07*length), .025*r)
            mesh.under_bolt((sign*.8*core,.531*r,end*.397*length), r)
        mesh.block("Graphite", (0, .603*r, end*.375*length), (1.53*core,.131*r,.053*length),.042*r)
        mesh.block("Satin", (0, .551*r, end*.375*length), (1.36*core,.042*r,.029*length),.015*r)
    return mesh

def spindle(radius, width):
    """与轴承相接的转向节和制动钳。整体随转向节回正，不随轮圈滚动。"""
    mesh = _Mesh()
    r = radius
    x = -.5*width

    def turn(material, profile, steps=48):
        mesh.revolve(material, [(x+a*r, b*r) for a,b in profile], steps)

    turn("Graphite", [(-.245,.001),(-.245,.083),(-.211,.152),(-.17,.155),(-.15,.25),(.09,.25)])
    turn("Hub", [(-.17,.2),(-.17,.29),(-.14,.31),(-.07,.31),(-.05,.29),(-.05,.23)])
    mesh.block("Hub",(x-.07*r,.32*r,.16*r),(.175*r,.201*r,.32*r),.039*r)
    for z in (.075,.245):
        mesh.revolve("Rim", [(-.01*r,.037*r),(.01*r,.037*r),(.014*r,.001*r)], 6,
                     (x-.16*r,.322*r,z*r),-1)
    return mesh


def half_shaft(r):
    """两端万向节之间的伸缩段，局部 +X 指向轮毂。防尘套褶皱在转向时随间距变化。"""
    mesh = _Mesh()
    def turn(name, profile):
        mesh.revolve(name,[(x*r,y*r) for x,y in profile],40)
    turn("Graphite",[(-.23,0),(-.23,.073),(-.12,.115),(.12,.115),(.18,.089),(.84,.089),(.94,.114),(1.13,.106)])
    for i in range(5):
        start = .13+i*.142
        turn("Seal",[(start+x,y) for x,y in ((0,.084),(.04,.156),(.088,.157),(.142,.092))])
    for a in (.104,.85):
        turn("Satin",[(a-.03,.085),(a-.03,.117),(a+.02,.118),(a+.03,.085)])
    return mesh


def strut(radius):
    """下端为安装原点。弹簧沿减振器伸缩，有独立的上下托盘、镀铬导柱和限位胶。"""
    mesh = _Mesh()
    angle = 2*pi*np.arange(32)/32
    for name, path in (
        ("Hub", [(-.05,0),(-.05,.125),(-.01,.135),(.396,.135),(.419,.109),(.422,.064)]),
        ("Rim", [(.414,.058),(.926,.058)]),
        ("Seal", [(.706,.059),(.706,.088),(.722,.095),(.861,.095),(.879,.077)]),
        ("Graphite", [(.102,.131),(.102,.206),(.124,.211),(.157,.206),(.157,.127)]),
        ("Graphite", [(.811,.078),(.811,.211),(.858,.211),(.861,.184),(.896,.173),(.936,.12),(.936,0)]),
    ):
        y,r = np.asarray(path).T[:,:,None]
        mesh.rings(name,radius*np.stack([r*np.cos(angle), y+0*angle, -r*np.sin(angle)],-1))
    t = np.linspace(0,2*pi*5.6,130)
    centers = np.column_stack([.169*np.cos(t),.174+.622*t/t[-1],-.169*np.sin(t)])
    tangent = _unit(np.gradient(centers,axis=0))
    outward = np.column_stack([np.cos(t),np.zeros_like(t),-np.sin(t)])
    across = _unit(np.cross(tangent,outward))
    a = (2*pi*np.arange(10)/10)[None,:,None]
    normal = np.cos(a)*outward[:,None]+np.sin(a)*across[:,None]
    mesh.rings("Satin",radius*(centers[:,None]+.024*normal),normal)
    return mesh


def _inspection_lid(tire, materials):
    """部分简模只保留一块与黑胎同色的封闭圆柱。仅对确认的空白外端盖补轮心检修盖。"""
    from .vehicle_import import Part

    r = tire.radius
    if tire.trail or abs(tire.center[0]) < 1.55*r:
        return False
    sign = 1 if tire.center[0]>0 else -1
    cap = None
    outside = 0.
    for p in tire.rollers:
        if p.material!=tire.rollers[0].material or any(k not in ("NORMAL","POSITION") for k in p.arrays):
            return False
        xyz = (p.xyz-tire.center)/r
        d = np.linalg.norm(xyz[:,1:],axis=1)
        x = sign*xyz[:,0]
        outside = max(outside,x.max())
        # 两圈等半径顶点和完整盖板。带文字、孔位、倒角或独立外部螺丝的原件不加盖。
        if .64<d.min()<.9 and np.ptp(d)<.002 and np.ptp(x)>.2 and len(d)>=36:
            faces = xyz[p.faces]
            area = np.cross(faces[:,1]-faces[:,0],faces[:,2]-faces[:,0])[:,0]
            disc = abs(area[(sign*faces[:,:,0]>x.max()-.001).all(1)]).sum()*.5
            if disc > .985*pi*d.max()**2:
                cap = float(x.max()),float(d.mean())
    if cap is None or outside-cap[0]>.002:
        return False

    x,rad = cap
    cover = _Mesh()
    def ring(key, profile, steps=88, y=0., z=0.):
        cover.revolve(key,[(a*r,b*rad*r) for a,b in profile],steps,(sign*x*r,y*rad*r,z*rad*r),sign)
    ring("Graphite",[(-.007,.995),(.001,.994),(.009,.981),(.010,.922),(.008,.895),(.007,.001)])
    ring("Hub",[(.009,.85),(.014,.823),(.015,.788),(.011,.769),(.011,.591),(.017,.571),(.017,.001)])
    ring("Satin",[(.016,.267),(.019,.26),(.02,.234),(.019,.225)])
    ring("Graphite",[(.017,.231),(.023,.221),(.024,.001)])
    for a in np.arange(6)*pi/3+pi/6:
        y,z = .462*np.sin(a),.462*np.cos(a)
        ring("Recess",[(.016,.079),(.019,.07),(.019,.001)],24,y,z)
        ring("Satin",[(.019,.049),(.023,.045),(.024,.027)],16,y,z)
        ring("Recess",[(.023,.028),(.0245,.024),(.0245,.001)],6,y,z)
    ring("Marker",[(.011,.032),(.014,.03),(.014,.001)],20,.807,0.)
    for arrays,indices,index in cover.parts(materials):
        arrays["POSITION"] += tire.center
        tire.rollers.append(Part("Wheel service cover",arrays,indices,index,""))
    return True


def _grey_rim(tire, finish):
    """在原有整圈接缝处分开无纹灰胎和同色轮辋，不跨过三角面。"""
    from .wheel_islands import _subset, _vertex_keys

    outer = tire.rollers[0]
    v = (outer.xyz - tire.center) / tire.radius
    d = np.linalg.norm(v[:, 1:], axis=1)
    rim = d[outer.faces].max(1) < 0.81
    if not rim.any() or rim.all():
        return
    # 硬边、法线或 UV 接缝上的顶点可能重合但不共用索引。
    inside = np.unique(outer.faces[rim])
    outside = np.unique(outer.faces[~rim])
    keys = _vertex_keys(v, 12.0)
    common = outside[np.isin(keys[outside], keys[inside])]
    if len(common) < 20 or np.ptp(d[common]) > 0.014 or d[common].min() < 0.73:
        return
    theta = np.sort(np.arctan2(*v[common, 1:].T))
    if np.diff(theta, append=theta[0] + 2 * pi).max() > 0.55:
        return
    inner = _subset(outer, rim)
    inner.material = finish
    tire.rollers[0] = _subset(outer, ~rim)
    tire.rollers.append(inner)


def dress_rollers(tires, materials, *, details=None):
    """仅给无贴图、无花纹的实心轮补足圆周采样，保留原轮的断面、轮宽和轮毂。"""
    from .vehicle_import import Part

    variants = {}

    def finish(index, surface):
        key = (index, surface)
        if key not in variants:
            src = materials[index]
            pbr = dict(src["pbrMetallicRoughness"])
            pbr["roughnessFactor"] = 0.62 if surface else 0.345
            pbr["metallicFactor"] = 0.0 if surface else 0.48
            label = "实心胎" if surface else "轮毂烤漆"
            variants[key] = len(materials)
            variant = dict(src, name=f"{label} / {index}", pbrMetallicRoughness=pbr)
            if surface and "KHR_materials_clearcoat" in src.get("extensions", {}):
                variant["extensions"] = {
                    k: v for k, v in src["extensions"].items() if k != "KHR_materials_clearcoat"
                }
                if not variant["extensions"]:
                    variant.pop("extensions")
            materials.append(variant)
        return variants[key]

    added = lids = 0
    for tire in tires:
        if not tire.rollers:
            continue
        outer = tire.rollers[0]
        idx = outer.material
        if idx is None or any(k not in ("POSITION", "NORMAL") for k in outer.arrays):
            continue
        m = materials[idx]
        pbr = m.get("pbrMetallicRoughness", {})
        rgb = pbr.get("baseColorFactor", (1, 1, 1))
        extensions = m.get("extensions", {})
        coat = extensions.get("KHR_materials_clearcoat", {})
        # 透光、法线贴图、花纹与独立材质分区按原件保留。允许无贴图的镜面参数。
        if (
            pbr.get("metallicFactor", 1.0) > 0.15
            or m.get("alphaMode", "OPAQUE") != "OPAQUE"
            or set(extensions) - {"KHR_materials_clearcoat", "KHR_materials_specular"}
            or any(
                not isinstance(part, dict) or any("Texture" in k for k in part)
                for part in (m, pbr, *extensions.values())
            )
        ):
            continue
        r = tire.radius
        yz = (outer.xyz[:, 1:] - tire.center[1:]) / r
        d = np.linalg.norm(yz, axis=1)
        if d.min() < 0.12 or not 0.989 <= d.max() <= 1.016:
            continue
        black = max(rgb[:3]) <= 0.065 and not coat.get("clearcoatFactor", 0)
        small_pair = tire.label.startswith("caster_twins_")
        if small_pair and black and len(tire.rollers) == 1 and len(d) <= 96 and d.min() > 0.84:
            # 四对轮均已由两侧轮圈及同轴关系确认。稀疏棱柱没有独立轮心，
            # 保持轮厚和同组接地半径，按原轴位重建连续胎肩、轮辋与轴承内圈。
            parts = []
            for arrays, faces, material in roller(r, tire.thickness, idx, materials, crowned=True):
                arrays["POSITION"] += tire.center
                parts.append(Part("Caster tread and rim", arrays, faces, material, materials[material]["name"]))
            tire.rollers[:] = parts
            if details is not None:
                details["roundedCasters"] = details.get("roundedCasters", 0) + 1
            added += 1
            continue
        # 无贴图的灰色整体轮常与轴套共用一层清漆。保留胎色，仅分离两种表面的粗糙度。
        grey = (
            str(m.get("name", "")).strip().lower() in {"浅灰", "灰色", "grey", "light grey", "gray", "light gray"}
            and len(rgb) >= 3
            and 0.22 < min(rgb[:3]) < 0.72
            and max(rgb[:3]) - min(rgb[:3]) < 0.075
            and not m.get("emissiveFactor")
            and len(tire.rollers) >= 4
            and any(p.material == idx for p in tire.rollers[1:])
        )
        if black:
            lids += int(_inspection_lid(tire, materials))
        if black or grey:
            outer.material = finish(idx, True)
            for p in tire.rollers[1:]:
                if p.material == idx and np.linalg.norm(p.xyz[:, 1:] - tire.center[1:], axis=1).max() < 0.91 * r:
                    p.material = finish(idx, False)
        if grey:
            _grey_rim(tire, finish(idx, False))
            if outer is not tire.rollers[0]:
                outer = tire.rollers[0]
                yz = (outer.xyz[:, 1:] - tire.center[1:]) / r
                d = np.linalg.norm(yz, axis=1)
        # 无纹实心胎有时只有十几个圆周分段，接地半径在转动中跳变。限定连续的中央带，
        # 不跨越切口或分色块。小脚轮的肩部明显更圆，胎冠的外缘必须回收到原表面内。
        near = d > (0.96 if tire.trail else 0.97)
        angles = np.sort(np.arctan2(*yz[near].T))
        # 成组的小轮已经逐只核对完整轮圈，原件每 1/6 圈可能只有一个顶点。
        if small_pair:
            angles = np.sort(np.arctan2(*yz.T))
        if len(angles) < 12 or np.diff(angles, append=angles[0] + 2 * pi).max() > (1.1 if small_pair else 0.72):
            continue
        x = (outer.xyz[:, 0] - tire.center[0]) / tire.thickness
        width = min(-x[near].min(), x[near].max(), 0.43)
        if width < 0.085 or np.any((abs(x) < 0.78 * width) & (d > 0.84) & (d < 0.955)):
            continue
        if any(
            np.any(
                (np.abs(p.xyz[:, 0] - tire.center[0]) < width * tire.thickness)
                & (np.linalg.norm(p.xyz[:, 1:] - tire.center[1:], axis=1) > 0.96 * r)
            )
            for p in tire.rollers[1:]
        ):
            continue
        arc = _Mesh()
        profile = [(-1.02, 0.942), (-0.993, 0.982), (-0.95, 0.998), (-0.88, 1.0017)]
        if black and width > 0.25:
            profile.extend([(-0.44, 1.0025), (-0.40, 1.0011), (-0.36, 1.0025)])
        elif grey and width > 0.25:
            profile.extend([(-0.47, 1.0025), (-0.42, 0.99945), (-0.37, 1.0025)])
        profile.append((0, 1.003))
        full = profile + [(-x, y) for x, y in reversed(profile[:-1])]
        # 保持名义外径和主销位置。对低面数原件也限制退让量，不拉伸轮毂。
        retreat = np.maximum(0.0, d - 0.997) + np.clip((d - 0.95) / 0.047, 0.0, 1.0) * 0.002
        outer.xyz[:, 1:] -= yz * r * (retreat / d)[:, None]
        arc.revolve("Tire", [(x * width * tire.thickness, y * r / 1.003) for x, y in full], 128)
        arrays, indices, _ = next(arc.parts([]))
        arrays["POSITION"] += tire.center
        tire.rollers.append(Part("Solid tread", arrays, indices, outer.material, outer.mat_name))
        added += 1
    return added, lids


def roller(radius, thickness, material, materials, *, crowned=False, single=False):
    """实心滚轮。货叉用平胎，双联脚轮保留窄胎冠和通轴间隙。"""
    mesh = _Mesh()
    half = 0.5 * thickness
    profile = [
        (-1, 0.46),
        (-1, 0.86),
        (-0.985, 0.95),
        (-0.934, 0.99),
        (-0.827, 1),
        (0.827, 1),
        (0.934, 0.99),
        (0.985, 0.95),
        (1, 0.86),
        (1, 0.46),
    ]
    if crowned:
        # 直径方向采用保留的胎面，胎肩按同系列双联轮的圆弧收至轮辋。
        inner = [
            (0.267, 1.0),
            (0.409, 0.986),
            (0.576, 0.967),
            (0.647, 0.955),
            (0.664, 0.949),
            (0.676, 0.940),
            (0.69, 0.941),
            (0.706, 0.946),
            (0.73, 0.942),
            (0.866, 0.911),
            (0.967, 0.886),
            (1.0, 0.868),
            (1.0, 0.79),
            (0.986, 0.78),
            (0.987, 0.76),
            (1.0, 0.747),
            (1.0, 0.55),
            (0.98, 0.524),
            (0.98, 0.46),
        ]
        if single:
            # 单脚轮的胎冠更宽，胎肩经残留横截面校核。半宽从两侧肩部顶点测得。
            inner = [(0.555, 1.0), (0.68, 0.982), (0.741, 0.971), (0.79, 0.95),
                     (0.895, 0.89), (0.966, 0.827), (1.0, 0.787), (1.0, 0.56),
                     (0.98, 0.524), (0.98, 0.46)]
        material = _material(materials, "Tire")
        profile = [(-x, y) for x, y in reversed(inner)] + inner
    mesh.revolve("Tire", [(x * half, y * radius) for x, y in profile])
    # 不将新增的橡胶色覆盖到原车的聚氨酯轮上。
    arrays, indices, _ = next(mesh.parts([]))
    yield arrays, indices, material
    mesh = _Mesh()
    for direction in (1, -1):
        for key, section in (
            ("Hub", [(0.0, 0.47), (0.94, 0.47), (0.971, 0.415), (0.971, 0.244)]),
            ("Satin", [(0.96, 0.25), (1.01, 0.23), (1.012, 0.183), (0.96, 0.176)]),
            ("Recess", [(0.95, 0.184), (0.96, 0.166 if crowned else 0.001)]),
        ):
            mesh.revolve(key, [(x * half, y * radius) for x, y in section], 48, direction=direction)
    yield from mesh.parts(materials)
