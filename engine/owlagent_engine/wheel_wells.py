"""为工业简模里整片封死的下护板补出轮槽。按轮缘与转向主销修整局部面，仅处理演示副本。"""

from __future__ import annotations

import re
import numpy as np

from . import drive_geometry as geometry
from .wheel_rig import _check


def _outline(center, half, bevel):
    x, z = half
    d = bevel
    return (
        np.asarray(
            [(-x, -z + d), (-x + d, -z), (x - d, -z), (x, -z + d), (x, z - d), (x - d, z), (-x + d, z), (-x, z - d)]
        )
        + center
    )


def _planes(tri, outline, height):
    if height is not None:
        yield height - tri[:, 1]
        tri = tri[:, ::2]
    for a, b in zip(outline, np.roll(outline, -1, axis=0)):
        yield (b[0] - a[0]) * (tri[:, 1] - a[1]) - (b[1] - a[1]) * (tri[:, 0] - a[0])


def _difference(tri, outline, height=None):
    """三角形减去凸多边形。返回重心坐标，法线和 UV 使用相同权重。"""
    yield from _fragments(_planes(tri, outline, height))


def _fragments(planes):
    poly = list(np.eye(3))
    for side in planes:
        if not poly:
            break
        outer, inner = [], []
        p = poly[-1]
        d = float(p @ side)
        for q in poly:
            h = float(q @ side)
            if (d < 0) != (h < 0):
                hit = p + (q - p) * (d / (d - h))
                outer.append(hit)
                inner.append(hit)
            (outer if h < 0 else inner).append(q)
            p, d = q, h
        for i in range(2, len(outer)):
            weight = np.array([outer[0], outer[i - 1], outer[i]])
            if abs(np.linalg.det(weight)) > 1.0e-9:
                yield weight
        poly = inner


def _candidate(part, center, half, radius, top):
    xyz = part.xyz
    lo, hi = part.extent()
    if lo[1] > top or np.any(lo[::2] > center + half) or np.any(hi[::2] < center - half):
        return None
    pos = xyz[part.faces]
    low = pos.min(1)
    high = pos.max(1)
    ids = np.flatnonzero(
        (high[:, 1] < top)
        & (high[:, 1] - low[:, 1] < radius * 0.012)
        & (low[:, ::2] < center + half).all(1)
        & (high[:, ::2] > center - half).all(1)
    )
    if not 0 < len(ids) <= 700:
        return None
    # 护板必须在轮组中心确实有实体。已有开口、竖直裙板和轮架保持原样。
    a = pos[ids, :, ::2] - center
    b = np.roll(a, -1, axis=1)
    det = a[:, :, 0] * b[:, :, 1] - a[:, :, 1] * b[:, :, 0]
    through = ((det >= -1.0e-9).all(1) | (det <= 1.0e-9).all(1)) & (abs(det.sum(1)) > radius**2 * 0.005)
    height = float(low[ids[through], 1].min()) if through.any() else None
    return ids, height


def _punch(part, ids, outline, *, height=None):
    extra = []
    for idx in ids:
        tri = part.xyz[part.faces[idx]]
        for weights in _difference(tri[:, ::2] if height is None else tri, outline, height):
            extra.append((idx, weights))
    _replace_faces(part, ids, extra)
    _check(len(part.faces) > 0)


def _replace_faces(part, ids, extra):
    mask = np.ones(len(part.faces), dtype=bool)
    mask[ids] = False
    retained = part.faces[mask]
    if extra:
        start = len(part.xyz)
        src, weights = zip(*extra)
        for k, a in part.arrays.items():
            v = (np.asarray(weights) @ a[part.faces[list(src)]]).reshape(-1, a.shape[1])
            if k == "NORMAL":
                v = geometry._unit(v)
            part.arrays[k] = np.concatenate([a, v.astype(a.dtype)])
        retained = np.concatenate([retained, np.arange(start, start + 3 * len(extra)).reshape((-1, 3))])
    part.faces = retained


def _profile(axes, limit, r, offset, left, right, trail):
    # 沿轮胎横轴求左右端面最远点，再加上轮缘向该平面的投影。
    turn = np.linspace(-limit, limit, 17) if limit else np.zeros(1)
    c, s = np.cos(turn), np.sin(turn)
    axial = np.outer(c, axes[:, 0]) - np.outer(s, axes[:, 2])
    reach = np.maximum((offset + left) * axial, (offset + right) * axial)
    reach += r * np.sqrt(np.maximum(0.0, 1.0 - axial * axial))
    if trail:
        reach -= trail * (np.outer(s, axes[:, 0]) + np.outer(c, axes[:, 2]))
    return reach.max(axis=0)


def _envelope(tire, pivot, anchor, length, flex):
    """根据主销位置、轮辋宽度和实际滚动半径，确定车轮在整个转向行程内所需的空间。"""
    r = float(tire.radius)
    x, _, z = tire.center
    cx = np.array([x if pivot is None else pivot, r, z + tire.trail])
    if tire.roller_material is not None:
        half = tire.thickness * 0.506
        left, right = -half, half
    elif tire.rollers:
        left = min(p.xyz[:, 0].min() for p in tire.rollers) - x
        right = max(p.xyz[:, 0].max() for p in tire.rollers) - x
    else:
        return
    if max(abs(left), abs(right)) > 1.32 * r or abs(cx[0] - x) > 1.6 * r:
        return
    axes = np.vstack((np.eye(3), -np.eye(3)))
    offset = x - cx[0]
    a = np.arange(48) * np.pi / 24
    c, s = np.cos(a), np.sin(a)
    if tire.trail and abs(tire.initial) > 0.02:
        # 起始方向相反的脚轮可能回转整圈。沿轮缘采样，避免将等高圆柱穿过上盖。
        t = np.linspace(-np.pi / 2, np.pi / 2, 45)
        side = max(abs(offset + left), abs(offset + right))
        rho = np.hypot(side, tire.trail + r * np.cos(t))
        normals = np.vstack(
            [axes]
            + [
                np.column_stack((s * np.cos(h), np.full_like(a, np.sin(h)), c * np.cos(h)))
                for h in np.arange(-2, 3) * np.pi / 6
            ]
        )
        extent = (
            np.outer(rho, np.linalg.norm(normals[:, ::2], axis=1)) + np.outer(r * np.sin(t), normals[:, 1])
        ).max(axis=0)
    else:
        # 固定滚轮只留滚动间隙。朝前的偏置脚轮按最大转角加拖距计算，不贯穿邻近裙板。
        normals = np.vstack([axes, np.column_stack([c * 0, c, s])])
        limit = 0.0
        if not fixed_axle(tire) and (tire.trail or abs(z - anchor) >= 0.006 * length):
            limit = np.deg2rad(32)
            if tire.trail:
                limit += np.arcsin(min(1.0, tire.trail / (0.33 * length) * np.tan(limit)))
            else:
                limit = min(limit, np.arctan2(abs(z - anchor), max(0.26 * length, length / 1.18 - abs(cx[0]))))
            normals = np.vstack([normals, np.column_stack((s, 0 * c, c)), np.column_stack((c, s, 0 * c))])
        extent = _profile(normals, limit, r, offset, left, right, tire.trail)
    levels = extent + 0.026 * r + min(0.11 * r, flex) * np.abs(normals[:, 1])
    return cx, np.maximum(levels[:3], levels[3:6]), normals, levels


def fixed_axle(tire):
    return (tire.roller_material is not None and not tire.trail) or bool(
        re.search(r"货叉|承载轮|load wheel|fork roller", tire.label, re.I)
    )


def _cut_envelope(part, cx, half, normals, levels):
    """只重建与活动范围相交的局部面，保留切口边缘原有的法线和贴图。"""
    if not len(part.faces):
        return False
    lo, hi = part.extent()
    if np.any(lo > cx + half) or np.any(hi < cx - half):
        return False
    pos = part.xyz[part.faces]
    ids = np.flatnonzero(((pos.min(1) < cx + half) & (pos.max(1) > cx - half)).all(1))
    if not 0 < len(ids) <= 24000:
        return False
    # 限制每批投影的临时内存。只对切口边缘的三角面逐点插值。
    extra, remove = [], []
    for start in range(0, len(ids), 768):
        group = ids[start : start + 768]
        sides = levels - (pos[group] - cx) @ normals.T
        present = (sides.max(1) > 1.0e-8).all(1)
        if not present.any():
            continue
        remove.append(group[present])
        boundary = present & (sides.min(1) < 0).any(1)
        for i, cut in zip(group[boundary], sides[boundary].transpose((0, 2, 1))):
            extra.extend((i, weights) for weights in _fragments(cut[cut.min(1) < 0]))
        if len(extra) > 6400:
            return False
    if not remove:
        return False
    _replace_faces(part, np.concatenate(remove), extra)
    if len(part.faces):
        where, idx = np.unique(part.faces.ravel(), return_inverse=True)
        part.arrays = {k: v[where] for k, v in part.arrays.items()}
        part.faces = idx.reshape((-1, 3))
    return True


def _carrier_envelope(tire, pivot, anchor, length, flex):
    """按叉臂和减速器下半部实际轮廓让开底板。顶部安装面不参与切割。"""
    if not tire.carrier or fixed_axle(tire) or not tire.trail and abs(tire.center[2] - anchor) < 0.006 * length:
        return
    if sum(len(p.xyz) for p in tire.carrier) > 36000:
        return
    r = tire.radius
    x, _, z = tire.center
    center = np.array((x if pivot is None else pivot, r, z + tire.trail))
    points = (np.concatenate([q.xyz for q in tire.carrier]) - center) / r
    if (
        points[:, 1].max() < 0.65
        or points[:, 1].min() < -0.95
        or np.linalg.norm(points[:, ::2], axis=1).max() > 2.4
    ):
        return
    # 半径沿高度分段，避开上盖、回转支承和轮腔外沿。仅扫过实际可能到达的角度。
    band = points[points[:, 1] < 1.065]
    if len(band) < 12:
        return
    limit = np.deg2rad(32)
    if tire.trail:
        limit = (
            np.pi
            if abs(tire.initial) > 0.02
            else limit + np.arcsin(min(1.0, tire.trail / (0.33 * length) * np.tan(limit)))
        )
    # 对每一条平面法向求极值。水平方向合并相邻方位角，避免构造每个转角的整套网格。
    azimuth = np.arctan2(band[:, 0], band[:, 2])
    polar = np.hypot(band[:, 0], band[:, 2])
    phi = np.arange(36) * np.pi / 18
    rows = [np.vstack([np.eye(3), -np.eye(3)])]
    for lat in (-np.pi / 3, -np.pi / 6, 0.0, np.pi / 4):
        rows.append(
            np.column_stack((np.sin(phi) * np.cos(lat), np.full_like(phi, np.sin(lat)), np.cos(phi) * np.cos(lat)))
        )
    normals = np.concatenate(rows)
    # 点到目标方向的角距在转角行程内时，投影就是极径。
    support = []
    for angle in phi:
        diff = np.abs((azimuth - angle + np.pi) % (2 * np.pi) - np.pi)
        support.append(polar * np.cos(np.maximum(0.0, diff - limit)))
    horizontal = np.array(support)
    y = band[:, 1]
    boundaries = [
        horizontal[9].max(),
        y.max(),
        horizontal[0].max(),
        horizontal[27].max(),
        -y.min(),
        horizontal[18].max(),
    ]
    for lat in (-np.pi / 3, -np.pi / 6, 0.0, np.pi / 4):
        boundaries.extend((horizontal * np.cos(lat) + y * np.sin(lat)).max(axis=1))
    extent = r * (np.array(boundaries) + 0.026) + min(0.11 * r, flex) * np.abs(normals[:, 1])
    extent[1] = min(0.90 * r, extent[1])
    return center, np.maximum(extent[:3], extent[3:6]), normals, extent


def seat_drive(body, tires, dim, anchor):
    """当后置舵轮本来就穿过后罩时，只在演示副本内给轮组让位，保留整幅原装后罩。"""
    length = dim[2]
    drives = [
        p
        for p in tires
        if p.kingpin is not None
        and p.carrier
        and not p.trail
        and p.center[2] < -0.25 * length
        and abs(p.center[0]) < 0.18 * p.radius
    ]
    if len(drives) != 1 or anchor <= 0:
        return 0.0
    tire = drives[0]
    r = tire.radius
    # 只有灯具和后罩同时存在且原始车轮已侵入护罩时才处理。
    group = []
    for part in body:
        if not re.search(r"灯带|light strip", part.mat_name, re.I):
            continue
        rel = (part.xyz - tire.center) / r
        inside = rel[(np.abs(rel[:, 0]) < 0.48 * tire.thickness / r) & (rel[:, 2] < -0.45)]
        if len(inside) and np.linalg.norm(inside[:, 1:], axis=1).min() < 1.16:
            group.append(part.label)
    if len(group) != 1:
        return 0.0
    panels = [p for p in body if p.label == group[0]]
    if len(panels) < 2:
        return 0.0
    blockers = np.concatenate([p.xyz for p in panels])
    points = (blockers - tire.center) / r
    core = points[(np.abs(points[:, 0]) < 0.5 * tire.thickness / r) & (points[:, 2] < -0.46)]
    if not len(core) or np.linalg.norm(core[:, 1:], axis=1).min() >= 1.0:
        return 0.0
    close = points[(np.abs(points[:, 0]) < 1.1) & (points[:, 1] < 1.08) & (points[:, 2] < -0.46)]
    if not len(close) or points[:, 2].min() < -1.23:
        return 0.0
    offset = float((1.15 + close[:, 2].max()) * r)
    if not 0.01 * r < offset < min(0.049 * length, 0.58 * r):
        return 0.0
    if any(
        np.linalg.norm(q.center[::2] - tire.center[::2]) <= q.radius + 1.35 * r + offset
        for q in tires
        if q is not tire
    ):
        return 0.0
    tire.center[2] += offset
    for p in tire.rollers + tire.carrier:
        p.xyz[:, 2] += offset
    return offset


def _clear(body, tires, pivots, length, anchor):
    clearance = min(q.xyz[:, 1].min() for q in body)
    relieved = False
    flex = max(0.0, min(0.031 * max(q.radius for q in tires), 0.0048 * length, 0.49 * clearance))
    for tire, pivot in zip(tires, pivots):
        for build in (_envelope, _carrier_envelope):
            envelope = build(tire, pivot, anchor, length, flex)
            if envelope:
                for part in body:
                    relieved |= _cut_envelope(part, *envelope)
    body[:] = [part for part in body if len(part.faces)]
    _check(bool(body))
    return relieved


def _liner(mesh, center, half, y, top, r):
    # 倒角法兰位于护板外面，内衬向上封口，四周螺栓不随轮胎滚动。
    def band(material, sections):
        rows = []
        for outset, height in sections:
            line = _outline(center, half + outset * r, 0.16 * r)
            rows.append(np.column_stack([line[:, 0], np.full(8, height), line[:, 1]]))
        mesh.rings(material, np.stack(rows))

    lip = y - 0.024 * r
    band(
        "Graphite",
        [
            (0.111, y + 0.006 * r),
            (0.11, lip),
            (0.09, lip - 0.014 * r),
            (-0.015, lip - 0.014 * r),
            (-0.026, lip),
            (-0.026, y + 0.088 * r),
        ],
    )
    band("Recess", [(-0.025, y + 0.07 * r), (-0.025, top)])
    corners = _outline(center, half - 0.025 * r, 0.16 * r)
    v = np.column_stack([corners[:, 0], np.full(8, top), corners[:, 1]])
    mesh.add("Recess", v, np.tile([0, -1, 0], (8, 1)), np.asarray([(0, i, i + 1) for i in range(1, 7)]))
    if top > 2.20 * r:
        # 车架载荷经固定轴套传到转向架，中心轴在支座内伸缩。最下缘始终高于胎冠。
        angle = np.arange(36) * (np.pi / 18)
        origin = np.array([center[0], top, center[1]])
        for name, profile in (
            ("Graphite", [(0.003, 0.314), (0.03, 0.314), (0.055, 0.282), (0.055, 0.184)]),
            ("Satin", [(0.038, 0.186), (0.071, 0.186), (0.082, 0.175), (0.082, 0.141)]),
            ("Hub", [(0.075, 0.145), (0.114, 0.145), (0.118, 0.132), (0.118, 0.001)]),
        ):
            down, radius = np.array(profile).T[:, :, None] * r
            mesh.rings(
                name, origin + np.stack([radius * np.cos(angle), -down + 0 * angle, radius * np.sin(angle)], -1)
            )
    for sign in (-1, 1):
        for dy in (-0.60, 0.60):
            mesh.under_bolt(
                (center[0] + sign * (half[0] + 0.048 * r), lip - 0.013 * r, center[1] + dy * half[1]), r * 0.75
            )


def _axle_rod(body, tire, center, opening):
    """居中的成对驱动轮可能将实物销轴并入底盘。只有同名、同轴、长度与轮间距吻合才随轮架转动。"""
    r = tire.radius
    origin = np.array([center[0], r, center[1]])
    found = []
    for p in body:
        if p.label != tire.label or not 20 <= len(p.xyz) <= 1024:
            continue
        low, high = p.extent()
        w, h, d = high - low
        if (
            np.linalg.norm(0.5 * (low + high) - origin) > 0.032 * r
            or abs(h - d) > 0.022 * r
            or not 0.17 * r < h < 0.54 * r
            or not opening - 0.035 * r < w < opening + 0.26 * r
        ):
            continue
        radii = np.linalg.norm(p.xyz[:, 1:] - origin[1:], axis=1)
        if radii.max() < 0.54 * h and (radii > 0.46 * h).sum() >= 16:
            found.append(p)
    if len(found) != 1:
        return False
    tire.carrier.extend(found)
    body[:] = [p for p in body if p is not found[0]]
    return True


def _twin_pin(tire, gap):
    mesh = geometry._Mesh()
    r = tire.radius
    z = -tire.trail
    shaft = gap * 0.5 + 0.045 * r
    mesh.revolve("Graphite", [(-shaft, 0.14 * r), (shaft, 0.14 * r)], 28, (0.0, 0.0, z))
    mesh.block("Hub", (0.0, 0.156 * r, z), (0.54 * gap, 0.487 * r, 0.39 * r), 0.048 * r)
    return mesh


def bracket(half_width, radius, dual, *, shaft=True, end_caps=False):
    mesh = geometry._Mesh()
    r = radius
    # 车轴、叉形支架及转盘属于随动件，与轮圈分开。
    side = half_width + 0.072 * r
    spans = [0.0] if dual else [-side, side]
    for x in spans:
        mesh.block("Hub", (x, 0.508 * r, 0.0), (0.10 * r, 1.36 * r, 0.33 * r), 0.042 * r)
        for d in (-1, 1):
            mesh.revolve(
                "Satin",
                [(a * r, b * r) for a, b in ((0.04, 0.137), (0.068, 0.135), (0.074, 0.104), (0.075, 0.001))],
                24,
                (x, 0, 0),
                d,
            )
            mesh.revolve(
                "Graphite",
                [(0.073 * r, 0.074 * r), (0.096 * r, 0.067 * r), (0.097 * r, 0.001 * r)],
                6,
                (x, 0, 0),
                d,
            )
    if shaft:
        mesh.revolve("Graphite", [(-side, 0.112 * r), (side, 0.112 * r)], 32)
        if end_caps:
            # 固定销轴穿过两侧轴承，止退螺帽与支架同向，不随轮胎滚动。
            for d in (-1, 1):
                origin = (d * half_width, 0, 0)
                mesh.revolve(
                    "Graphite",
                    [(a * r, b * r) for a, b in ((-0.31, 0.163), (0.017, 0.163), (0.023, 0.14), (0.023, 0.105))],
                    40,
                    origin,
                    d,
                )
                mesh.revolve(
                    "Satin",
                    [(a * r, b * r) for a, b in ((0.021, 0.124), (0.07, 0.124), (0.082, 0.111), (0.082, 0.001))],
                    6,
                    origin,
                    d,
                )
    mesh.block(
        "Graphite", (0.0, 1.164 * r, 0.0), (max(0.48 * r, side * 2 + 0.12 * r), 0.146 * r, 0.384 * r), 0.041 * r
    )
    return mesh


def _seat(body, tire, dim):
    """简化的整幅护板会把车轴连同下半胎一起封住。只给已确认的转向总成局部留空。"""
    w, h, l = dim
    r = tire.radius
    center = np.array([tire.kingpin, tire.center[2] + tire.trail], dtype=float)
    sweep = max(np.linalg.norm(p.xyz[:, ::2] - center, axis=1).max() for p in tire.rollers + tire.carrier)
    top = max(p.xyz[:, 1].max() for p in tire.rollers + tire.carrier) + 0.033 * r
    half = np.full(2, sweep + 0.085 * r)
    if (
        sweep > 1.4 * r
        or abs(center[0]) + half[0] + 0.15 * r > 0.5 * w
        or abs(center[1]) + half[1] + 0.15 * r > 0.5 * l
        or top > 0.96 * h
        or top > 3.0 * r
    ):
        return
    holes, levels = [], []
    for p in body:
        lo, hi = p.extent()
        if (
            lo[1] > 1.07 * r
            or hi[0] - lo[0] < 5 * r
            or hi[1] < top
            or p.label != tire.label
            or hi[2] < center[1] - half[1]
            or lo[2] > center[1] + half[1]
        ):
            continue
        triangles = p.xyz[p.faces]
        low, high = triangles.min(1), triangles.max(1)
        ids = np.flatnonzero(
            (low[:, 1] < top) & (high[:, ::2] > center - half).all(1) & (low[:, ::2] < center + half).all(1)
        )
        if (
            not len(ids)
            or len(ids) > 60
            or not (low[ids, 0] < center[0] - 1.9 * r).all()
            or not (high[ids, 0] > center[0] + 1.9 * r).all()
        ):
            continue
        hit = _candidate(p, center, half, r, top)
        if hit and hit[1] is not None:
            levels.append(hit[1])
        holes.append((p, ids))
    if not levels or not 0.14 * r < min(levels) < 0.95 * r or not 1 <= len(holes) <= 3:
        return
    outline = _outline(center, half, 0.16 * r)
    for p, ids in holes:
        _punch(p, ids, outline, height=top)
    return center, half, min(levels), top, r


def _flange_level(hits, center, half, low, r):
    """支架与护板合成同一实体时，内衬接在整幅底板上，不能接在悬空的窄支架上。"""
    planes = []
    for part, ids in hits:
        for tri in part.xyz[part.faces[ids]]:
            y = float(tri[:, 1].min())
            if low - 0.01 * r <= y <= 2.14 * r:
                planes.append((y, tri[:, ::2] - center))
    planes.sort(key=lambda item: item[0])
    begin = 0
    while begin < len(planes):
        base = planes[begin][0]
        end = begin + 1
        while end < len(planes) and planes[end][0] - base < 0.012 * r:
            end += 1
        face = [tri for _, tri in planes[begin:end]]
        if _covered_area(face, half) >= 0.80 * 4 * np.prod(half):
            return base
        begin = end
    return low


def _trim_webs(panel, center, half, bottom, top, r):
    """只清除已打孔简模的轮槽内残片，保留车身外表、真实转盘和独立护罩。"""
    if panel.label.lower() != "body":
        return
    v = panel.xyz[panel.faces]
    low, high = v.min(1), v.max(1)
    ids = np.flatnonzero(
        (low[:, 1] < top)
        & (high[:, 1] > bottom)
        & (low[:, ::2] < center + half).all(1)
        & (high[:, ::2] > center - half).all(1)
        & (high[:, 1] - low[:, 1] > r * 0.012)
    )
    if not 0 < len(ids) <= 112:
        return
    # 按轮槽倒角边界和上下平面准确裁出体积，跨过顶板的侧面只裁去内部一段。
    outline = _outline(center, half - 0.012 * r, 0.16 * r)
    extra = []
    for idx in ids:
        tri = v[idx]
        planes = [tri[:, 1] - bottom, *_planes(tri, outline, top)]
        extra.extend((idx, weights) for weights in _fragments(planes))
    _replace_faces(panel, ids, extra)
    _check(len(panel.faces) > 0)


def fit(body, tires, pivots, dim, anchor, *, details=None):
    """只在侧边及上方均有余量时开槽。轮槽覆盖双轮共用立轴的整个转角。"""
    w, h, length = dim
    wells = geometry._Mesh()
    mounts = {}
    from .steering_unit import twins

    pins = twins(body, tires, pivots, length)
    done = set()
    for i, t in enumerate(tires):
        if t.roller_material is not None:
            continue
        if t.kingpin is not None:
            seat = _seat(body, t, dim)
            if seat:
                _liner(wells, *seat)
                mounts[i] = None
            continue
        if i in done or (t.carrier and not t.trail) or not t.rollers or ("叉" in t.label or "承载" in t.label):
            continue
        r = float(t.radius)
        x = t.center[0] if pivots[i] is None else pivots[i]
        z = t.center[2]
        group = [
            j for j, p in enumerate(pivots) if p is not None and p == x and abs(tires[j].center[2] - z) < 0.04 * r
        ]
        dual = len(group) == 2
        if dual:
            done.update(group)
        z += t.trail
        center = np.array([x, z], dtype=float)
        side = max(float(abs(p.xyz[:, 0] - x).max()) for j in (group or [i]) for p in tires[j].rollers)
        reach = side + (0.065 if dual else 0.188) * r
        allow_turn = abs(z - anchor) > 0.006 * length or abs(x) < w * 0.1
        sweep = min(np.hypot(reach, r), reach + 0.54 * r) if allow_turn else reach
        half = np.array([sweep + 0.094 * r, np.hypot(side, r) + 0.112 * r])
        top = 2.294 * r
        if t.trail:
            # 保留原件真实拖距和支架。按轮胎与轮架绕主销一整圈的包络留空，内衬上沿接固定座。
            moving = [p for j in group for p in tires[j].rollers + tires[j].carrier]
            if not dual or not any(tires[j].carrier for j in group):
                continue
            extent = max(np.linalg.norm(p.xyz[:, ::2] - center, axis=1).max() for p in moving)
            half[:] = extent + 0.11 * r
            top = max(p.xyz[:, 1].max() for p in moving) + 0.042 * r
            if extent > 2.3 * r or not 2 * r < top < 3.5 * r:
                continue
        if (
            abs(x) + half[0] + 0.145 * r >= 0.5 * w
            or abs(z) + half[1] + 0.145 * r >= 0.5 * length
            or top > 0.95 * h
            or (dual and not t.trail and abs(t.center[0] - x) - t.thickness / 2 < 0.11 * r)
        ):
            continue
        # 多个护板叠加的简模要同时打通。限制平面数，拒绝把密集的底盘细节当盖板。
        hits = []
        levels = []
        for p in body:
            if t.trail:
                lo, hi = p.extent()
                if np.any((hi - lo)[::2] < 2.1 * half):
                    continue
            shell = re.search(r"^(?:车身外壳|body shell)\b", p.label, re.I)
            if not (
                t.trail
                or shell
                or p.label.lower() == "body"
                or any(k in p.label for k in ("底盘", "机身底板", "base plate"))
            ):
                continue
            candidate = _candidate(p, center, half, r, top)
            if candidate:
                ids, height = candidate
                if shell:
                    # 仅在内层水平隔板与原轮胎明显重叠时让位，外罩轮廓与上部继续保留。
                    lo, hi = p.extent()
                    if (
                        height is None
                        or height > 1.75 * r
                        or len(ids) > 24
                        or np.any(lo[::2] >= center - half - 0.28 * r)
                        or np.any(hi[::2] <= center + half + 0.28 * r)
                    ):
                        continue
                hits.append((p, ids))
                if height is not None and not shell:
                    levels.append(height)
        # 简化双联轮的支承座常与车壳合并，底面可能在轮轴稍上方，仍需给上半胎留出转角。
        simple_pair = dual and t.label.startswith("caster_twins_")
        max_level = 1.36 if simple_pair else 1.11
        if not levels or not 0.115 * r < min(levels) < max_level * r or sum(len(ids) for _, ids in hits) > 320:
            continue
        y = min(levels)
        flange = _flange_level(hits, center, half, y, r) if simple_pair else y
        outline = _outline(center, half, 0.16 * r)
        for p, ids in hits:
            _punch(p, ids, outline)
            if len(ids) <= 32 and not (t.trail and i not in pins):
                _trim_webs(p, center, half, y, top, r)
        _liner(wells, center, half, flange, top, r)
        gap = 0.0
        if dual:
            a, b = (tires[k] for k in group)
            gap = abs(a.center[0] - b.center[0]) - 0.5 * (a.thickness + b.thickness)
        if i in pins and dual:
            mounts[i] = _twin_pin(t, gap)
        elif t.trail:
            mounts[i] = None
        else:
            shaft = not dual or not _axle_rod(body, t, center, gap)
            mounts[i] = bracket(side, r, dual, shaft=shaft, end_caps=simple_pair)
    relieved = _clear(body, tires, pivots, length, anchor)
    if details is not None:
        if relieved:
            details["wheelClearance"] = True
        if pins:
            details["twinSeats"] = len(pins)
    return wells, mounts


def _covered_area(triangles, half):
    """求原护板在矩形内的实际面积，已有开孔不补板。"""
    size = np.array(half)
    box = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1]]) * size
    area = 0.0
    for tri in triangles:
        if (tri.min(0) >= size).any() or (tri.max(0) <= -size).any():
            continue
        a, b = tri[1:] - tri[0]
        share = 1.0 - sum(abs(np.linalg.det(poly)) for poly in _difference(tri, box))
        area += share * abs(a[0] * b[1] - a[1] * b[0]) * 0.5
    return area


def service_cover(mesh, body, tires, dim):
    """只在裸露、平整的低矮车底板中央补示意检修盖。原始纹理、轮槽和分件优先。"""
    width, height, length = dim
    if height > 0.55 * length or not 0.36 * length < width < 1.15 * length:
        return False
    unit = min(width, length)
    if min(p.xyz[:, 1].min() for p in body) < 0.009 * unit:
        return False
    # 正中最底层须有覆盖面。结构复杂或有纹理的原件不再叠加附件。
    plates = []
    for part in body:
        lo, hi = part.extent()
        if lo[1] > 0.06 * unit or np.any(lo[::2] > 0.28 * unit) or np.any(hi[::2] < -0.28 * unit):
            continue
        if len(part.faces) > 8000 or any(k not in ("NORMAL", "POSITION") for k in part.arrays):
            return False
        nearby = _candidate(part, np.zeros(2), np.full(2, 0.3 * unit), 0.04 * unit, 0.06 * unit)
        if nearby and nearby[1] is not None:
            ids, y = nearby
            plates.append((y, part, ids))
    if not plates:
        return False
    y, plate, ids = min(plates, key=lambda q: q[0])
    tris = plate.xyz[plate.faces[ids]]
    faces = tris[(np.abs(tris[:, :, 1] - y) < 0.0006 * unit).all(1), :, ::2].astype(float)
    if not 1 <= len(faces) <= 256 or y < 0.0099 * unit:
        return False
    for ratio in ((0.272, 0.365), (0.196, 0.292), (0.277, 0.214), (0.253, 0.138)):
        half = np.asarray(ratio) * unit
        # 以转向主销为中心算车轮和支架的扫掠范围，四角与螺钉也不侵入活动区域。
        if any(
            np.all(np.abs([t.center[0], t.center[2] + t.trail]) < half + 2.15 * t.radius + t.trail) for t in tires
        ):
            continue
        if any(
            p.xyz[:, 1].min() < y - 0.0007 * unit
            and ((p.xyz[:, 1] < y - 0.0007 * unit) & (np.abs(p.xyz[:, ::2]) < half + 0.015 * unit).all(1)).any()
            for p in body
        ):
            continue
        if abs(_covered_area(faces, half) / (4 * half.prod()) - 1.0) < 0.0001:
            break
    else:
        return False
    # 密封垫、喷粉冲压板、加强筋及沉头紧固件。全部随车身俯仰，最低点离原平面不足 0.0065 个车宽。
    x, z = half

    def embossed(half, center, material, shape, bevel):
        contours = []
        for inset, drop in shape:
            line = _outline(center, np.array(half) - inset * unit, bevel * unit)
            contours.append(np.column_stack([line[:, 0], np.full(8, y - drop * unit), line[:, 1]]))
        mesh.rings(material, np.stack(contours))
        cap = contours[-1]
        mesh.add(material, cap, np.tile([0.0, -1.0, 0.0], (8, 1)), np.array([[0, i - 1, i] for i in range(2, 8)]))

    embossed(half, (0, 0), "Seal", [(0, -0.0005), (0, 0.00065), (0.002, 0.00115)], 0.024)
    embossed(half, (0, 0), "Graphite", [(0.005, 0.0009), (0.007, 0.0021), (0.009, 0.0028)], 0.022)
    for shift in (-0.49, 0, 0.49):
        embossed(
            (0.021 * unit, (0.771 if shift == 0 else 0.664) * z),
            (shift * x, 0.0),
            "Graphite",
            [(0, 0.0026), (0.003, 0.00325), (0.007, 0.00565), (0.009, 0.00585)],
            0.009,
        )
    for sign in (-1, 1):
        for depth in (-0.84, 0, 0.84):
            mesh.under_bolt(np.array([sign * 0.902 * x, y - 0.0024 * unit, depth * z]), 0.118 * unit)
    return True
