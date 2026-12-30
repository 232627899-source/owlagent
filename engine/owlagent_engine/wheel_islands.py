"""识别按材质合批的车轮。只沿已有网格的连通边界分件。"""
from __future__ import annotations

import math
import re

import numpy as np

from . import vehicle_import as src
from .wheel_rig import _check


def _vertex_keys(points, length):
    grid = np.ascontiguousarray(np.rint(points * (150000 / length)), dtype=np.int32)
    return grid.view("V12").ravel()


def _face_groups(part, length, static_height, weld):
    if weld:
        _, ids = np.unique(_vertex_keys(part.xyz, length), return_inverse=True)
    else:
        ids = np.arange(len(part.xyz))
    faces = ids[part.faces]
    parent = np.arange(ids.max() + 1, dtype=np.int32)
    # 每轮仅保留仍然跨组的面，长链用祖先压缩。
    for _ in range(32):
        a = parent[faces]
        lo = a.min(axis=1)
        mask = a.max(axis=1) != lo
        if not mask.any():
            break
        faces = a[mask]
        np.minimum.at(parent, faces.ravel(), lo[mask].repeat(3))
        for _ in range(24):
            nxt = parent[parent]
            if np.array_equal(nxt, parent):
                break
            parent = nxt
    else:
        raise ValueError("模型的网格连通关系过于复杂")
    labels = parent[ids[part.faces[:, 0]]]
    order = np.argsort(labels)
    cuts = 1 + np.flatnonzero(np.diff(labels[order]))
    if len(cuts) > 512:
        # 高处的装饰、螺纹和网面不参与轮组识别，全部保存在同一静态件中。
        low = part.xyz[part.faces, 1].min(1)
        starts = np.r_[0, cuts]
        static = np.minimum.reduceat(low[order], starts) > (
            0.10 * length if static_height is None else static_height
        )
        if static.any():
            n = np.diff(np.r_[starts, len(order)])
            labels[order[np.repeat(static, n)]] = parent.size
            order = np.argsort(labels)
            cuts = 1 + np.flatnonzero(np.diff(labels[order]))
    _check(len(cuts) < 4096)
    return np.split(order, cuts) if len(cuts) else [slice(None)]


def _subset(part, group):
    where, tri = np.unique(part.faces[group].ravel(), return_inverse=True)
    return src.Part(
        part.label,
        {k: v[where] for k, v in part.arrays.items()},
        tri.reshape((-1, 3)),
        part.material,
        part.mat_name,
    )


def _islands(part, length, *, static_height=None, weld=True):
    """默认缝合 UV 边界。组装件可仅按三角形原始索引拆分，保留相互接触的独立零件。"""
    if len(part.xyz) < 30:
        yield part
        return
    groups = _face_groups(part, length, static_height, weld)
    if len(groups) == 1:
        yield part
        return
    for group in groups:
        yield _subset(part, group)


def reclaim_hubs(body, wheels, length):
    """收回和车漆合批的轮盖与轮心。仅认同一节点内共边、完整落在轮内的独立连通件。"""
    targets = [t for t in wheels if t.rollers and not (t.trail or t.carrier or t.kingpin is not None)]
    if not targets:
        return 0

    def inside(points, tire):
        v = points - tire.center
        return (np.abs(v[:, 0]) <= 0.504 * tire.thickness) & ((v[:, 1:] ** 2).sum(1) < (0.94 * tire.radius) ** 2)

    keep = []
    assignments = []
    lookup = {}
    locked = re.compile(r"车架|支架|机架|撑板|制动|刹车|bracket|housing|frame|brake|caliper", re.I)
    for part in body:
        match = [t for t in targets if t.label == part.label]
        if (
            not match
            or src._STATIC.search(part.label)
            or locked.search(part.label + " " + part.mat_name)
            or part.xyz[:, 1].min() <= 0.004 * length
            or not 30 <= len(part.xyz) <= 260000
        ):
            keep.append(part)
            continue
        joins = []
        for t in match:
            mask = inside(part.xyz, t)
            if mask.sum() < 3:
                continue
            # 轮胎、轮毂和盖板可能分属三种材质，共边采用与分件相同的焊接公差。
            keys = _vertex_keys(part.xyz[mask], length)
            if id(t) not in lookup:
                lookup[id(t)] = np.unique(_vertex_keys(np.vstack([p.xyz for p in t.rollers]), length))
            rim = lookup[id(t)]
            same = rim[np.minimum(np.searchsorted(rim, keys), len(rim) - 1)] == keys
            if same.sum() >= 3:
                mask[mask] = same
                joins.append((t, mask))
        if not joins:
            keep.append(part)
            continue
        try:
            groups = _face_groups(part, length, max(t.radius for t, _ in joins) * 2.2, True)
        except ValueError:
            keep.append(part)
            continue
        left = np.ones(len(part.faces), bool)
        for group in groups:
            idx = part.faces[group].ravel()
            candidates = [
                t for t, seam in joins if np.count_nonzero(seam[idx]) >= 3 and inside(part.xyz[idx], t).all()
            ]
            if len(candidates) != 1:
                continue
            target = candidates[0]
            # 单个接触点（多张面共顶点）不足以证明共用轮毂。
            seam = next(s for t, s in joins if t is target)
            if len(np.unique(_vertex_keys(part.xyz[idx[seam[idx]]], length))) < 3:
                continue
            assignments.append((target, _subset(part, group)))
            left[group] = False
        if left.any():
            keep.append(part if left.all() else _subset(part, left))
    if not keep:
        return 0
    for target, component in assignments:
        target.rollers.append(component)
    body[:] = keep
    return len(assignments)


def _bounds(p):
    lo,hi = p.extent()
    return (hi+lo)*.5, hi-lo


def _separate(pieces, length):
    candidates = []
    for part in pieces:
        if part.extent()[0][1] > .004*length or src._STATIC.search(part.label):
            candidates.append(part)
            continue
        candidates.extend(_islands(part,length))
        _check(len(candidates)<8192)
    return candidates


def _missing_rollers(pieces, length):
    """在分件识别已失败时，区分扁平接地轮廓和不明确的滚动轴。"""
    from .vehicle_assembly import AssemblyError

    contact = [_bounds(p)[1] for p in pieces if p.extent()[0][1] <= 0.004 * length]
    if 3 <= len(contact) <= 16 and all(0 < 2 * y < min(x, z) for x, y, z in contact):
        raise AssemblyError(
            f"底部检测到 {len(contact)} 个扁平接地部件，无法确定轮胎直径和轮轴位置。"
            "请提供保留完整轮胎和轮毂的分件 GLB。原件未改动。"
        )
    raise ValueError("无法确定车轮轴向或轮位")


def _axis(pieces, extent, axis):
    if axis != "auto":
        return axis
    # 至少两只完整的低位圆轮给出一致轴向。材料色名不能单独作为依据。
    votes = [0.,0.,0.]
    length = float(max(extent[::2]))
    for part in pieces:
        if part.extent()[0][1] > .004*length:
            continue
        _,d = _bounds(part)
        for along,across in ((0,2),(2,0)):
            if not (.02*length<d[1]<.46*length and .9<d[along]/d[1]<1.10 and .06<d[across]/d[1]<.9):
                continue
            votes[along] += float(d[1])
    axis = 0 if votes[0] > votes[2] else 2
    if votes[axis] <= .08 * length or votes[axis] <= 1.5 * votes[2 - axis]:
        _missing_rollers(pieces, length)
    sign = "+"
    for regex,dir_ in ((r"货叉|fork blade",1), (r"牵引钩|tow[ _-]?hitch|rear[ _-]?wheel",-1)):
        pos = [_bounds(p)[0][axis] for p in pieces if re.search(regex,p.label+" "+p.mat_name,re.I)]
        if pos and abs(np.mean(pos))>.05*length:
            sign = "+" if np.mean(pos)*dir_>0 else "-"
            break
    return sign+"XYZ"[axis]


def _align(parts, center, basis):
    for p in parts:
        p.arrays["POSITION"] = (p.xyz-center) @ basis + center
        if "NORMAL" in p.arrays:
            p.arrays["NORMAL"] = p.arrays["NORMAL"] @ basis


def _joins_axle(part, pivot, center, gap, r):
    """长拖距轮叉的斜角可能越过两倍轮半径范围。只接纳同时跨过横轴和上支座的实件。"""
    local = (part.xyz - pivot) / r
    low,high = local.min(0),local.max(0)
    reach = gap / (2*r)
    if (low[0]>-reach or high[0]<reach or abs(high[0]+low[0])>.32 or low[1]>0
            or not 1.<high[1]<2.6 or np.linalg.norm(local[:,::2],axis=1).max()>2.42):
        return False
    z = (center[2]-pivot[2]) / r
    axle = np.hypot(local[:,1],local[:,2]-z)<.39
    mount = (local[:,1]>.7)&(np.abs(local[:,2])<.41)
    return bool(mount.any() and (axle&(local[:,0]<-reach)).any() and (axle&(local[:,0]>reach)).any())


def _pair(pair, remaining, length, index):
    """双联万向轮的两片轮胎可停在任意角度。由轮心连线和上支座共同确定轴向、拖距。"""
    a,b = pair
    c1,span1 = _bounds(a)
    c2,span2 = _bounds(b)
    base = (c1+c2)*.5
    r = float((span1[1]+span2[1])*.25)
    side = c1-c2
    side[1] = 0.
    gap = np.linalg.norm(side)
    if not (.44*r<gap<2*r):
        return None
    side /= gap
    front = np.array([-side[2],0.,side[0]],dtype="f")
    parts = []
    rings = []
    for p in remaining:
        q,d = _bounds(p)
        v = q-base
        if (abs(v[0])>2*r or abs(v[2])>2*r or not -.25*r<v[1]<3.45*r
                or max(d)>3.6*r or p.extent()[0][1]<.08*r):
            continue
        if p.label!=a.label and p.mat_name!=a.mat_name:
            continue
        along = float(v@front)
        across = abs(v@side)
        if abs(along)<1.85*r and across<1.8*r:
            parts.append(p)
        if (.18*r<abs(along)<1.5*r and across<.12*r and .7*r<v[1]<3.45*r and
                len(p.xyz)>=22 and .83*d[0]<d[2]<1.2*d[0] and d[1]<.85*d[0] and .3*r<d[0]<2.5*r):
            rings.append(along)
    if not rings or not parts:
        return None
    signed = float(np.median(rings))
    if abs(signed)<.18*r or np.max(np.abs(np.asarray(rings)-signed))>.19*r:
        return None
    if signed < 0:
        front = -front
        side = -side
    basis = np.column_stack((side, [0.,1.,0.], front)).astype("f")
    pivot = base+front*abs(signed)
    yaw = math.atan2(float(front[0]),float(front[2]))
    _align(pair,pivot,basis)
    tires = [src._tire(p,length) for p in pair]
    if any(t is None for t in tires) or abs(tires[0].radius-tires[1].radius)>.05*r:
        _align(pair,pivot,basis.T)
        return None
    _align(parts,pivot,basis)
    # 对齐滚动中心。转向绕上支座，轮轴保留真实拖距，不把支架并入滚动网格。
    # 低面数左右轮的包围盒略有差异。共轴轮的几何半径差小于 1% 时统一主销高度。
    if abs(tires[0].radius-tires[1].radius)<.01*r:
        tires[0].radius = tires[1].radius = max(t.radius for t in tires)
    for tire in tires:
        tire.label = f"caster_{index}"
        tire.center[2] = pivot[2]-abs(signed)
        tire.trail = abs(signed)
        tire.initial = yaw
    for p in parts:
        q,d = _bounds(p)
        target = min(tires,key=lambda t:abs(t.center[0]-q[0]))
        inside = np.linalg.norm(p.xyz[:,1:]-target.center[1:],axis=1).max()
        if (inside<1.005*r and abs(q[0]-target.center[0])<min(.78*r,.62*target.thickness)
                and d[0]<.98*gap
                and np.linalg.norm(q[1:]-target.center[1:])<.16*r):
            target.rollers.append(p)
        elif q[1]<2.75*r and (np.linalg.norm(p.xyz[:,::2]-pivot[::2],axis=1).max()<2*r
                              or _joins_axle(p,pivot,target.center,gap,r)):
            # 相邻液压件也可能和轮架同色、同名。绕立轴的包络必须落在支架范围内。
            tires[0].carrier.append(p)
        else:
            # 上座本身固定在底盘。仍保留它在原件中的方向。
            _align([p],pivot,basis.T)
    return tires


def _casters(groups,length):
    near = []
    for p in groups:
        center,d = _bounds(p)
        if (p.extent()[0][1]<.003*length and .016*length<d[1]<.25*length
                and len(p.xyz)>=35 and max(d[0],d[2])<1.17*d[1]):
            near.append((p,center,d))
    _check(len(near)<80)
    taken = set()
    tires = []
    for i,(p,c,d) in enumerate(near):
        if id(p) in taken:
            continue
        pairs = [q for q,cc,dd in near if q is not p and id(q) not in taken and p.label==q.label
                 and p.material==q.material and abs(dd[1]-d[1])<.05*d[1] and
                 .21*d[1]<np.linalg.norm(c-cc)<1.03*d[1]]
        if len(pairs)!=1:
            continue
        q = pairs[0]
        pair = _pair([p,q],(k for k in groups if id(k) not in taken),length,i)
        if pair:
            for tire in pair:
                taken.update(id(m) for m in tire.rollers+tire.carrier)
            tires.extend(pair)
    return tires, [p for p in groups if id(p) not in taken]


def _small_twins(groups, length):
    """高位搬运车简模有时只剩四对小轮圈，轮架已并入外壳。须逐对确认几何及分布。"""
    rings = []
    for part in groups:
        c,size = _bounds(part)
        if not (part.extent()[0][1]<.002*length and .019*length<size[1]<.07*length
                and .18*size[1]<size[0]<.40*size[1] and .92*size[1]<size[2]<1.08*size[1]
                and 32<=len(part.xyz)<=1024 and not src._STATIC.search(part.label)):
            continue
        offset = (part.xyz[:,1:]-c[1:])/size[1]
        lhs = np.column_stack((2*offset,np.ones(len(offset))))
        fit,_,rank,_ = np.linalg.lstsq(lhs,(offset**2).sum(1),rcond=None)
        uv = offset-fit[:2]
        radial = np.linalg.norm(uv,axis=1)
        radius = float(radial.max())
        phase = np.sort(np.arctan2(*uv.T))
        if (rank!=3 or not .472<radius<.538 or radial.min()<.85*radius or
                np.diff(phase,append=phase[0]+2*np.pi).max()>1.1):
            continue
        c[1:] += fit[:2]*size[1]
        rings.append(src.Tire(c,float(radius*size[1]),float(size[0]),"",[part],[]))
        if len(rings)>8:
            return [],groups
    if len(rings)!=8:
        return [],groups
    r = np.median([q.radius for q in rings])
    if any(abs(q.radius-r)>.035*r or abs(q.center[1]-q.radius)>.065*r
           or q.rollers[0].material!=rings[0].rollers[0].material for q in rings):
        return [],groups
    # 两列、两行，每一格应有恰好两只同轴轮，间距允许装配一只中央支架。
    for side in (-1,1):
        for end in (-1,1):
            pair = [q for q in rings if side*q.center[0]>.1*length and end*q.center[2]>.13*length]
            if len(pair)!=2:
                return [],groups
            a,b = pair
            offset = np.abs(a.center-b.center)
            if not .94*r<offset[0]<1.82*r or max(offset[1:])>.063*r:
                return [],groups
            a.center[2] = b.center[2] = (a.center[2]+b.center[2])*.5
            a.radius = b.radius = max(a.radius,b.radius)
            a.label = b.label = f"caster_twins_{side}_{end}"
    used = {id(q.rollers[0]) for q in rings}
    return rings,[p for p in groups if id(p) not in used]


def _balance_casters(parts, length):
    """单片平衡脚轮有时斜停。依据上支座圆盘确定前向和主销，须成对出现且轴距、轮径相符。"""
    candidates = []
    seats = []
    other = []
    for p in parts:
        c,d = _bounds(p)
        if abs(c[0])<.095*length or c[2]>-.21*length or c[1]>.14*length:
            continue
        other.append((p,c,d))
        if (len(p.xyz)>=70 and .032*length<d[1]<.083*length and
                c[1]-d[1]*.5<.003*length and .32*d[1]<min(d[0],d[2]) and max(d[0],d[2])<1.1*d[1]):
            candidates.append((p,c,d[1]*.5))
        if len(p.xyz)>=36 and .95*d[0]<d[2]<1.05*d[0] and d[1]<.16*d[0]:
            seats.append((c,d[0]))
    if not (2<=len(candidates)<=16 and 2<=len(seats)<=256):
        return [],parts
    jobs = []
    for p,c,r in candidates:
        match = [q for q,width in seats if 1.3*r<width<3.1*r and 1.06*r<q[1]-c[1]<1.64*r
                 and .31*r<np.linalg.norm((q-c)[::2])<.85*r]
        if not match:
            # 高位主销以两道同轴座圈确认位置，不能把相邻器件的单个螺栓当作转向轴。
            upper = [q for q,width in seats if 1.24*r<width<2.6*r and 2.2*r<q[1]-c[1]<2.93*r
                     and .31*r<np.linalg.norm((q-c)[::2])<1.05*r]
            if len(upper)>=2 and np.ptp([q[1] for q in upper])>.09*r:
                match = upper
        # 同轴上下轴承板可能分开导出，必须落在同一个主销轴线上。
        if match and np.linalg.norm(np.ptp(match,axis=0)[::2])<.035*r:
            jobs.append((p,c,r,min(match,key=lambda point:point[1])))
    if len(jobs)!=2:
        return [],parts
    (_,a,r1,_),(_,b,r2,_) = jobs
    if a[0]*b[0]>=0 or abs(a[2]-b[2])>.035*length or abs(r1-r2)>.05*r1:
        return [],parts

    taken = set()
    tires = []
    for i,(p,c,r,q) in enumerate(jobs):
        pivot = np.array([q[0],c[1],q[2]])
        trail = np.linalg.norm(pivot-c)
        front = (pivot-c)/trail
        basis = np.column_stack((np.cross([0.,1.,0.],front), [0.,1.,0.],front)).astype("f")
        high_seat = q[1]-c[1] > 2*r
        # 先验算两个候选轮。失败时不能改变进入普通圆轮检测的原始部件。
        aligned = []
        for piece,pos,d in other:
            local = (pos-c) @ basis
            if (abs(local[0])>1.29*r or np.linalg.norm(local[1:])>(1.34 if high_seat else 1.01)*r
                    or max(d)>(2.75 if high_seat else 2.46)*r
                    or pos[1]>=q[1]-.08*r or piece.label!=p.label):
                continue
            clone = src.Part(piece.label,dict(piece.arrays),piece.faces,piece.material,piece.mat_name)
            _align([clone],pivot,basis)
            if piece is p:
                clone.xyz[:,1] -= clone.xyz[:,1].min()
                tire = src._tire(clone,length)
                if tire is None or tire.thickness>1.25*r:
                    return [],parts
                tires.append(tire)
            else:
                aligned.append((clone,local))
            taken.add(id(piece))
        if len(tires)!=i+1:
            return [],parts
        tire = tires[-1]
        tire.label = f"balance_caster_{i}"
        tire.initial = math.atan2(float(front[0]),float(front[2]))
        tire.trail = float(trail)
        tire.center[0] = pivot[0]
        tire.center[2] = pivot[2]-trail
        for piece,local in aligned:
            if (np.linalg.norm(local[1:])<.16*r and
                    np.linalg.norm(piece.xyz[:,1:]-tire.center[1:],axis=1).max()<.86*r):
                tire.rollers.append(piece)
            else:
                tire.carrier.append(piece)
        if not tire.carrier:
            return [],parts
    return tires, [p for p in parts if id(p) not in taken]


def _cluster(components, length):
    """同一胎的不同着色面可以共用轴心。轮毂和轮胎一起转，不把切片误数成两只轮。"""
    tires, leftover = [], []
    for p in components:
        if src._STATIC.search(p.label):
            leftover.append(p)
            continue
        t = src._tire(p,length)
        if not t:
            leftover.append(p)
            continue
        same = next((s for s in tires if np.linalg.norm(s.center-t.center)<.12*t.radius
                     and abs(s.radius-t.radius)<.08*t.radius),None)
        if same:
            same.rollers.append(p)
            same.radius = max(t.radius,same.radius)
        else:
            tires.append(t)
            _check(len(tires)<=16)
    # 双色胎的单片外圆在上下两端未必对称。全部分色面共用同一轴心和接地半径，
    # 避免按第一片的轴心配其它片的半径，滚动后出现周期性陷地。
    for tire in tires:
        if len(tire.rollers) > 1:
            yz = np.concatenate([part.xyz[:, 1:] for part in tire.rollers])
            tire.center[1:] = 0.5 * (yz.min(0) + yz.max(0))
            tire.radius = float(np.linalg.norm(yz - tire.center[1:], axis=1).max())
    return tires,leftover


def _sweep_shells(contact, casters, mode):
    """同一双联轮组有时还带一层回转包络。仅隐藏与完整轮架同轴、着地且内外吻合的回转体。"""
    if mode != "differential" or not 2 <= len(contact) <= 6 or len(casters) != 2*len(contact):
        return False
    matched = set()
    for p in contact:
        if src._STATIC.search(p.label) or len(p.xyz) < 120:
            return False
        pair = [t for t in casters if t.trail > 0 and p.label == t.rollers[0].label
                and p.material == t.rollers[0].material]
        if (len(pair) != 2 or pair[0].label != pair[1].label or pair[0].label in matched
                or not any(t.carrier for t in pair)):
            return False
        matched.add(pair[0].label)
        center, size = _bounds(p)
        pivot = np.mean([t.center for t in pair], axis=0)
        pivot[2] += pair[0].trail
        r = pair[0].radius
        # 用原件真实胎面求包络，不把圆形支脚或一片挡泥板当成占位件。
        outer = max(float(np.linalg.norm((t.rollers[0].xyz - pivot)[:, ::2], axis=1).max()) for t in pair)
        if (np.linalg.norm((center-pivot)[::2]) > .018*r or not 2.05*r < size[1] < 2.9*r
                or not np.all(np.abs(size[::2]*.5-outer) < .055*outer)):
            return False
        xz = (p.xyz - pivot)[:, ::2]
        radial = np.linalg.norm(xz, axis=1)
        # 轴高处包住两只脚轮，底部接近轮胎的扫掠圆环。上下两圈都需要完整角覆盖。
        for mask, lo, hi in ((abs(p.xyz[:, 1]-r) < .18*r, .91*outer, 1.07*outer),
                             (p.xyz[:, 1] < .03*r, .22*r, 1.12*r)):
            points = xz[mask]
            if len(points) < 18 or radial[mask].min() < lo or radial[mask].max() > hi:
                return False
            angles = np.sort(np.arctan2(points[:, 1], points[:, 0]))
            if np.diff(angles, append=angles[0]+2*np.pi).max() > .62:
                return False
    return True


def _raise_blades(body, tires, length):
    """合并导出的平衡重车。只有两支完整、对称、贴地且延伸到车头的钢叉才允许同步离地。"""
    blades = []
    for p in body:
        if len(p.xyz)<100:
            continue
        lo,hi = p.extent()
        width,h,span = (hi-lo)/length
        if (lo[1]<.001*length and hi[2]>.36*length and lo[2]>-.06*length and
                .02<width<.075 and .10<h<.33 and span>.32):
            blades.append((lo,hi))
    if len(blades)!=2 or not any(abs(t.center[0])<.06*length and t.center[2]<-.22*length for t in tires):
        return False
    (ll,lh),(rl,rh) = blades
    if (abs(ll[0]+rh[0])>.025*length or abs(ll[0]-rl[0])<.12*length or
            np.max(np.abs((lh-ll)-(rh-rl)))>.01*length or abs(lh[2]-rh[2])>.01*length):
        return False
    # 刃尖、耐磨条和主件可能分开存储。一起抬起，紧靠门架的零件保持不动。
    for p in body:
        lo,hi = p.extent()
        if any(lo[0]>a[0]-.002*length and hi[0]<b[0]+.002*length and lo[2]>a[2]-.007*length
               and (hi[1]<.045*length or (hi[2]-lo[2])>.32*length and lo[1]<.001*length)
               for a,b in blades):
            p.xyz[:,1] += .010*length
    return True


def _mode(tires, length, fork):
    fixed = [t for t in tires if not src._CASTER.search(t.label)]
    _check(len(fixed)>=2)
    z = np.array([t.center[2] for t in fixed])
    wide = max(abs(t.center[0]) for t in fixed)
    mid = [t for t in fixed if abs(t.center[0])<.28*wide]
    load = [t for t in fixed if len(mid)==1 and t.center[2]>mid[0].center[2]+.28*length]
    # 有些合并导出的堆高车只有通用材质名。还需同时满足后置中驱、对称小滚轮和明显轴距。
    paired = (len(load) in (2,4,6,8) and mid[0].center[2]<-.15*length and
              all(t.radius<.58*mid[0].radius and any(
                  abs(t.center[0]+s.center[0]-2*mid[0].center[0])<.023*length and abs(t.center[2]-s.center[2])<.01*length
                  and abs(t.radius-s.radius)<.1*t.radius for s in load if s is not t) for t in load))
    tricycle = (len(fixed)==3 and len(load)==2 and mid[0].center[2]<-.12*length and
                abs(load[0].center[2]-load[1].center[2])<.02*length and
                abs(load[0].center[0]+load[1].center[0]-2*mid[0].center[0])<.028*length and
                abs(load[0].radius-load[1].radius)<.08*load[0].radius)
    if fork or paired or tricycle:
        # 货叉前端承载轮固定，车身中线上的驱动轮负责转向。
        _check(len(mid)==1)
        _check(len(load)>=2 and np.ptp([s.center[0] for s in load])>.15*length)
        anchor = np.mean([s.center[2] for s in load])
        _check(all(abs(anchor-s.center[2])<.12*length for s in load))
        for t in load:
            t.label = "承载轮"
        return "rear",float(anchor)
    if np.ptp(z)<.06*length:
        return "differential",float(np.mean(z))
    # 两个相对的主驱动轮居中，其他轮按其所在支座方向转动。
    drives = [t for t in fixed if t.radius>.94*max(s.radius for s in fixed)]
    if len(drives)==2 and abs(drives[0].center[2]-drives[1].center[2])<.045*length:
        anchor = .5*(drives[0].center[2]+drives[1].center[2])
        if abs(anchor)<.13*length:
            return "differential",float(anchor)
    if len(fixed)>=4:
        return "opposed",float((z.min()+z.max())*.5)
    raise ValueError("车轮分布不明确")


def identify(pieces, axis):
    """先识别完整圆轮，再确认承载轮与装在同一支架上的双联脚轮。"""
    _check(0<len(pieces)<=4096)
    lo = np.min([p.xyz.min(0) for p in pieces],axis=0)
    hi = np.max([p.xyz.max(0) for p in pieces],axis=0)
    origin = (lo+hi)*.5
    origin[1] = lo[1]
    for p in pieces:
        p.xyz[:] -= origin
    extent = hi-lo
    span = float(max(extent[::2]))
    _check(.04<span<24)
    components = _separate(pieces,span)
    axis = _axis(components,extent,axis)
    basis = src.orientation_basis(axis)
    w,h,length = map(float,np.abs(basis) @ extent)
    if not (.04 < length < 24 and .15 * length < w < 1.8 * length and .045 * length < h < 4.5 * length):
        _missing_rollers(components, span)
    # 用原件的活动部件标注定向。只有完整圆轮或已验证的聚氨酯滚轮可进入运动层次。
    fork = any(re.search(r"货叉|承载轮|fork blade|fork roller",p.label+" "+p.mat_name,re.I) for p in pieces)
    for p in components:
        p.arrays["POSITION"] = p.xyz @ basis.T
        if "NORMAL" in p.arrays:
            p.arrays["NORMAL"] = p.arrays["NORMAL"] @ basis.T
    # 完整轮优先。无总成名称的聚氨酯轮只有四处残弧全部通过对称检查才可重建。
    load = []
    if any("滚轮" in p.mat_name for p in pieces):
        labels = {p.material for p in pieces if "滚轮" in p.mat_name}
        for material in labels:
            group = [p for p in components if p.material==material]
            if len(group)!=4 or all(src._tire(p,length) for p in group):
                continue
            height = max(p.xyz[:,1].max() for p in group)-min(p.xyz[:,1].min() for p in group)
            restored = src._fit_rollers(group,length,float(height),material)
            if restored:
                load = restored
                components = [p for p in components if p.material!=material]
                fork = True
                break
    casters,unpaired = _casters(components,length)
    balance,unpaired = _balance_casters(unpaired,length)
    casters.extend(balance)
    if not casters and not fork:
        casters,unpaired = _small_twins(unpaired,length)
    wheels,others = _cluster(unpaired,length)
    if h>=3*length:
        _check(len(casters)==8 and len(wheels)==2 and all(src._matches(t.rollers[0]) for t in wheels))
    lowered = False
    if len(wheels)==1 and len(casters)==2 and not load and wheels[0].center[2]<-.12*length:
        raised = [p for p in others if "滚轮" in p.mat_name and len(p.xyz)>=120 and p.xyz[:,1].min()>.002*length]
        if len(raised)==1:
            from . import fork_linkage
            lifted = fork_linkage.lower(raised[0],[p for p in others if p is not raised[0]],length)
            if lifted:
                load,hardware = lifted
                others = [p for p in others if p is not raised[0]]+hardware
                lowered = True
    wheels.extend(load)
    if len(wheels) + len(casters) < 2:
        _missing_rollers(components, span)
    _check(len(wheels) + len(casters) <= 16)
    mixed_axle = None
    if len(wheels) == 3 and not casters and not fork:
        from .wheel_variants import mixed

        evidence = mixed(others, wheels, length)
        if evidence:
            casters, others, mixed_axle = evidence
    body = [p for p in others if not src._attach(p, wheels)]
    tires = wheels + casters
    centers = np.array([t.center for t in tires])
    _check(body and centers[:, 0].min() < -0.12 * w and centers[:, 0].max() > 0.12 * w)
    for i, t in enumerate(tires):
        _check(all(np.linalg.norm(centers[i] - c) > 0.2 * t.radius for c in centers[:i]))
        _check(abs(t.center[1] - t.radius) < 0.09 * t.radius)
    raised = _raise_blades(body, tires, length)
    mode, anchor = ("front", mixed_axle) if mixed_axle is not None else _mode(tires, length, fork or raised)
    # 个别螺钉或底板薄边会成为原件最低点。只有轮组完整、接触件很小且很薄才整体微调。
    # 无法确认的着地轮、支腿、碰撞包围体不能删除或抬高来冒充可用底盘。
    contact = [p for p in body if p.xyz[:, 1].min() <= 0.00015 * length]
    swept = int(mixed_axle is not None)
    if _sweep_shells(contact, casters, mode):
        # 仅用于新导出的动画，原始模型中的网格不改动。
        skip = {id(p) for p in contact}
        body = [p for p in body if id(p) not in skip]
        _check(body)
        swept = len(skip)
        contact = []
    inferred = False
    if mode == "differential" and not casters and len(contact) == 5 and len(tires) == 2:
        from .caster_profiles import restore

        extra = restore(body, contact, tires, length)
        if extra:
            remove = {id(p) for p in contact}
            body = [p for p in body if id(p) not in remove]
            _check(body)
            tires.extend(extra)
            contact = []
            inferred = True
    singles = False
    if mode == "differential" and not casters and len(tires) == 2:
        from .caster_profiles import restore_singles

        recovered = restore_singles(body, tires, length)
        if recovered:
            extra, body = recovered
            tires.extend(extra)
            contact = []
            singles = True
    pose = False
    if contact and mode == "rear" and not casters:
        from .wheel_variants import separate_pose

        pose = separate_pose(body, tires, contact, length)
        if pose:
            contact = []
    if contact:
        _check(len(contact) <= 3 and len(tires) >= 3 and mode == "rear")
        for p in contact:
            _, size = _bounds(p)
            _check(max(size) < 0.04 * length and size[1] < 0.015 * length and min(size) < 0.006 * length)
        for p in body:
            p.xyz[:, 1] += 0.001 * length
    tires.sort(key=lambda t: (-round(float(t.center[2]) / length, 2), -float(t.center[0])))
    return (
        dict(
            size=(w, h, length),
            mode=mode,
            anchor=anchor,
            axis=axis,
            raised=raised,
            housingLift=0.001 * length if contact else 0.0,
            sweepShells=swept,
            rollersLowered=lowered,
            profileCasters=inferred,
            singleCasters=singles,
            steeringPose=pose,
            mixedAxle=mixed_axle is not None,
        ),
        body,
        tires,
    )
