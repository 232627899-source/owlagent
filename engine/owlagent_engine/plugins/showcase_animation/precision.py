"""在渲染副本中细化规则回转件。只调整轮胎外皮，保留装配基准、轮轴与支承件轨迹。"""
import math

import bmesh
import numpy as np
from mathutils import Vector


def _moving(obj):
    while obj is not None:
        if obj.animation_data or obj.constraints:
            return True
        obj = obj.parent
    return False


def _axis(obj):
    ext = [abs(b-a) for a, b in zip(obj.bound_box[0], obj.bound_box[6])]
    width, low, high = sorted(ext)
    if low > 0 and width < .68 * low and low >= .985 * high:
        return ext.index(width)


def _ring(obj, axis):
    """只沿周向增加顶点，保留轴向截面的槽底、胎肩和台阶。"""
    mesh = obj.data
    if (obj.modifiers or obj.vertex_groups or obj.library or mesh.library or mesh.shape_keys or
            mesh.users != 1 or mesh.animation_data or mesh.has_custom_normals or mesh.uv_layers or
            not 48 <= len(mesh.vertices) <= 9000 or any(len(p.vertices) != 4 for p in mesh.polygons)):
        return False
    u, v = (axis+1) % 3, (axis+2) % 3
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        layer = bm.verts.layers.float.new("oa_radius")
        tol = obj.dimensions[u] * .00001
        for pt in bm.verts:
            pt[layer] = math.hypot(pt.co[u], pt.co[v])
            if pt[layer] < tol:
                return False
        rings = []
        for edge in bm.edges:
            a, b = edge.verts
            if abs(a.co[axis]-b.co[axis]) < tol and abs(a[layer]-b[layer]) < tol:
                rings.append(edge)
                edge.tag = True
            else:
                edge.tag = False
        if not rings or any(sum(e.tag for e in pt.link_edges) != 2 for pt in bm.verts):
            return False
        ratios = [e.calc_length()/e.verts[0][layer] for e in rings]
        if min(ratios) < .995*max(ratios) or not .038 < max(ratios) < .27:
            return False
        steps = min(4, math.ceil(26*max(ratios)))
        bmesh.ops.subdivide_edges(bm, edges=rings, cuts=steps-1, use_grid_fill=True)
        for pt in bm.verts:
            scale = pt[layer]/math.hypot(pt.co[u], pt.co[v])
            if not .9999 <= scale <= 1.012:
                return False
            pt.co[u] *= scale
            pt.co[v] *= scale
        bm.verts.layers.float.remove(layer)
        bm.normal_update()
        bm.to_mesh(mesh)
        mesh.update()
        return True
    finally:
        bm.free()


def _roller(obj):
    if not (obj.active_material and any(k in obj.active_material.name.casefold()
                                       for k in ("滚轮", "roller", "滚筒"))):
        return
    lo, hi = map(Vector, (obj.bound_box[0], obj.bound_box[6]))
    size = hi - lo
    for i in range(3):
        a, b = size[(i+1) % 3], size[(i+2) % 3]
        if a > 0 and abs(a-b) < a*.025 and size[i] > 0 and abs(size[i]-a) > .08*a:
            return obj, i, (lo+hi)*.5, size[i]*.5, a*.5


class _Skin:
    def __init__(self, obj, axis):
        self.obj, self.axis = obj, axis
        base = np.empty(len(obj.data.vertices)*3, dtype=np.float32)
        obj.data.vertices.foreach_get("co", base)
        self.base = base.reshape(-1, 3)
        self.side = [(axis+1) % 3, (axis+2) % 3]
        self.radius = np.linalg.norm(self.base[:, self.side], axis=1)
        self.R = float(self.radius.max())
        self.outer = self.radius > self.R*.84
        self.points = self.base[self.outer].copy()
        self.r = self.radius[self.outer]
        self.axial = self.points[:, axis]
        self.width = float(np.max(np.abs(self.axial)))
        self.normal = self.points[:, self.side]/self.r[:, None]
        self.dirty = False

    def deform(self, rollers, floors, unit):
        mw = self.obj.matrix_world
        scale = mw.to_scale()
        if min(scale) <= 1e-6 or max(scale) > 1.001*min(scale):
            self.restore()
            return None
        m = unit * scale[0]
        r = self.R
        center = mw.translation
        axis = mw.to_3x3().col[self.axis].normalized()
        if abs(axis.z) > .12 or not .085 <= r*m <= 1.85:
            self.restore()
            return None
        inverse = mw.inverted_safe()
        low = (center.z-r*scale[0])
        floor = next((z for x0, y0, x1, y1, z in floors
                      if x0 < center.x < x1 and y0 < center.y < y1 and -.001 < (low-z)*unit < .002), None)
        shift = np.zeros_like(self.r)
        contacts = 0
        patches = []
        for mid, along, half, radius in rollers:
            if (mid-center).length > (r*scale[0] + radius + half)*1.12:
                continue
            p = inverse @ mid
            h = half/scale[0]
            rr = radius/scale[0]
            if rr > r*.45 or (mid.z-center.z) > -.28*r*scale[0] or abs(p[self.axis]) > self.width+h+rr:
                continue
            d = inverse.to_3x3() @ along
            d.normalize()
            if abs(d[self.axis]) < .62:
                continue
            u, v = self.side
            gap = math.hypot(p[u], p[v])-rr-r
            if gap > h or gap < -r*.1-h:
                continue
            # 滚轮轴线可以相对轮轴偏转。在每个截面上按有限长度求最近支点。
            t = np.clip((self.axial-p[self.axis])/d[self.axis], -h, h)
            x, y = p[u]+d[u]*t, p[v]+d[v]*t
            outer = np.hypot(x, y)
            off = self.axial-(p[self.axis]+d[self.axis]*t)
            overlap = self.r + rr - outer
            if not np.any((overlap > 0) & (overlap < r*.09) & (np.abs(off) < rr)):
                continue
            # 以实际过盈量为上限，沿接触切向和轴向平滑衰减。刚性内圈保持不变。
            amount = np.clip(overlap, 0, r*.08)
            tangent = self.normal[:, 0]*y - self.normal[:, 1]*x
            in_front = self.normal[:, 0]*x + self.normal[:, 1]*y > r*.8
            radial = np.clip((self.r/r-.84)/.115, 0., 1.)
            breadth = .04*r + np.sqrt(2*rr*amount)
            weight = np.exp(-(tangent/breadth)**2-(off/(rr*1.05))**2)
            change = amount * weight * in_front * (radial*radial*(3-2*radial))
            if change.max()*m > .00002:
                contacts += 1
                patches.append((np.asarray(p), np.asarray(d), h, rr))
                np.maximum(shift, change, out=shift)
        # 检查斜放滚轮的圆筒和端面。沿胎面法向解最小退让量，消除槽肩处的剩余穿插。
        for p, direction, half, rr in patches:
            near = np.abs(self.axial - p[self.axis]) < half+rr
            original = self.points[near]
            n = np.zeros_like(original)
            n[:, self.side] = -self.normal[near]
            delta = original-p+n*shift[near, None]
            along = delta @ direction
            perp = delta - np.outer(along, direction)
            dist2 = np.sum(perp*perp, axis=1)
            inside = (abs(along) < half) & (dist2 < rr**2)
            if not inside.any():
                continue
            nd = n @ direction
            a = np.maximum(1.-nd*nd, .001)
            b = np.sum(n*perp, axis=1)
            advance = (np.sqrt(np.maximum(0., b*b+a*(rr*rr-dist2)))-b)/a
            cap = (half-np.sign(nd)*along)/np.maximum(abs(nd), .00001)
            shift[near] += np.where(inside, np.minimum(advance, cap)+.000015/m, 0)
        np.minimum(shift, r*.08, out=shift)
        surface = self.points.copy()
        surface[:, self.side] -= self.normal*shift[:, None]
        if floor is not None:
            # 胎面接地处只消除圆弧的点接触，不移动轮心、胎圈或槽底。
            local_up = np.asarray(tuple(mw.to_3x3().row[2]), dtype=np.float32)/scale[0]
            dist = surface @ local_up + (center.z-floor)/scale[0]
            edge = min(.005/m, r*.016)
            k = np.clip((dist-edge*.35)/(.65*edge), 0., 1.)
            load = max(0., min(1., 1.-(low-floor)*unit/.002))
            sag = (1-k*k*(3-2*k))*np.minimum(dist, edge)*load
            surface -= sag[:, None]*local_up
        if floor is not None or contacts:
            updated = self.base.copy()
            updated[self.outer] = surface
            self.write(updated)
            self.dirty = True
        else:
            self.restore()
        return contacts, float(shift.max())*m, floor is not None

    def write(self, points):
        self.obj.data.vertices.foreach_set("co", points.ravel())
        self.obj.data.update()

    def restore(self):
        if self.dirty:
            self.write(self.base)
            self.dirty = False


class Precision:
    def __init__(self, scene, motion=True):
        self.unit = max(.0001, scene.unit_settings.scale_length)
        self.skins = []
        self.rollers = []
        self.floors = []
        wheels = []
        count = 0
        for obj in scene.objects:
            if (obj.type != 'MESH' or obj.is_instancer or not obj.active_material
                    or (obj.hide_render and not obj.animation_data)):
                continue
            name = obj.active_material.name.casefold()
            if any(s in name for s in ("地坪", "混凝土地面", "floor")) and len(obj.data.polygons)==1 and not _moving(obj):
                corners = [obj.matrix_world @ p.co for p in obj.data.vertices]
                if len(corners)==4 and max(p.z for p in corners)-min(p.z for p in corners)<1e-6 and not obj.modifiers:
                    self.floors.append((min(p.x for p in corners), min(p.y for p in corners),
                                        max(p.x for p in corners), max(p.y for p in corners), corners[0].z))
            roller = _roller(obj)
            if roller:
                self.rollers.append(roller)
            tire = any(s in name for s in ("轮胎", "tyre", "tire"))
            if tire or any(s in name for s in ("轮辋", "制动盘", "brake disc", "rim metal")):
                ax = _axis(obj)
                if ax is not None:
                    wheels.append((obj, ax, tire))
        for obj, ax, tire in wheels:
            if len(wheels) > 24 and not _moving(obj):
                continue
            refined = _ring(obj, ax)
            if refined:
                count += 1
                if tire:
                    obj.data["OwlRadialAxis"] = ax
            if (motion and tire and obj.data.get("OwlRadialAxis") == ax
                    and obj.data.users == 1 and not obj.data.shape_keys and not obj.modifiers
                    and not obj.data.animation_data and not obj.library and not obj.data.library):
                self.skins.append(_Skin(obj, ax))
        print("OwlAgent radial", count, "deformable", len(self.skins), "rollers", len(self.rollers), flush=True)

    def update(self):
        supports = []
        for obj, axis, center, length, radius in self.rollers:
            if obj.hide_render:
                continue
            mw = obj.matrix_world
            s = mw.to_scale()
            a, b = s[(axis+1)%3], s[(axis+2)%3]
            if min(s)>0 and abs(a-b) < a*.03:
                supports.append((mw @ center, mw.to_3x3().col[axis].normalized(), length*s[axis], radius*a))
        values = [result for skin in self.skins if not skin.obj.hide_render
                  and (result := skin.deform(supports, self.floors, self.unit))]
        return dict(接地轮数=sum(v[2] for v in values), 受压轮数=sum(v[0]>0 for v in values),
                    最大形变毫米=round(max((v[1] for v in values), default=0)*1000, 2))
