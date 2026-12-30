"""识别只保留胎冠、扫掠体和四处上座的轻量底盘。尺寸不全时拒绝推断。"""

from __future__ import annotations

from math import pi

import numpy as np

from . import drive_geometry
from .vehicle_import import Tire, Part, _STATIC
from .wheel_islands import _bounds


def _ring(xz, radius, tolerance, gap=0.53):
    if len(xz) < 14 or abs(np.linalg.norm(xz, axis=1) - radius).max() > tolerance:
        return False
    a = np.sort(np.arctan2(xz[:, 1], xz[:, 0]))
    return np.diff(a, append=a[0] + 2 * pi).max() < gap


def _seat(shell, seats, r):
    # 上座为两圈等径的开口圆筒。封闭的地脚、支撑板或护盖不属于脚轮。
    c, d = _bounds(shell)
    if not (1.72 * r < d[1] < 1.9 * r and 3.2 * r < min(d[0], d[2]) <= max(d[0], d[2]) < 3.46 * r):
        return
    found = []
    for p, q in seats:
        if np.linalg.norm((q - c)[::2]) > 0.026 * r:
            continue
        v = (p.xyz - q) / r
        if (np.max(v[p.faces, 1], axis=1) < -0.31).any():
            continue
        if not (
            abs((p.xyz[:, 1].min() - shell.xyz[:, 1].max()) / r) < 0.01
            and _ring(v[v[:, 1] < -0.36, ::2], 1.333, 0.028)
            and _ring(v[v[:, 1] > 0.36, ::2], 1.333, 0.028)
        ):
            continue
        found.append(q)
    if len(found) != 1:
        return
    pivot = found[0]
    # 四处都要验证底部、中腰、收口的径向剖面和整圈角度覆盖。
    h = shell.xyz[:, 1] / r
    v = (shell.xyz[:, ::2] - pivot[::2]) / r
    for band, radius, eps, gap in (
        (h < 0.04, 1.07, 0.026, 1.01),
        (abs(h - 1.0) < 0.27, 1.647, 0.051, 0.89),
        (h > 1.775, 1.334, 0.024, 0.27),
    ):
        if not _ring(v[band], radius, eps, gap):
            return
    return pivot


def _central_pair(drives, length):
    return not (
        len(drives) != 2
        or abs(drives[0].radius - drives[1].radius) > 0.01 * drives[0].radius
        or abs(drives[0].center[0] + drives[1].center[0]) > 0.002 * length
        or any(abs(t.center[2]) > 0.02 * length or abs(t.center[0]) < 0.19 * length for t in drives)
    )


def _plate(part, corners, bottom, top):
    """保留上座八条原边和安装方向，闭合残缺装配体与车架之间的窄缝。"""
    center = corners.mean(0)
    v = corners - center
    v = v[np.argsort(-np.arctan2(v[:, 1], v[:, 0]))]
    mesh = drive_geometry._Mesh()
    h = top - bottom
    rings = []
    for y, scale in (
        # 按短边核算孔壁净空，给主销留出车身俯仰和侧倾时所需的径向间隙。
        (bottom, 0.26),
        (bottom, 0.985),
        (bottom + 0.06 * h, 1),
        (top - 0.06 * h, 1),
        (top, 0.985),
        (top, 0.26),
        (bottom, 0.26),
    ):
        x, z = (center + scale * v).T
        rings.append(np.column_stack((x, np.full(len(x), y), z)))
    mesh.rings("Hub", np.stack(rings))
    arrays, faces, _ = next(mesh.parts([]))
    return Part(part.label, arrays, faces, part.material, part.mat_name)


def _single(part, seats, length):
    """从转向后的单轮装配体取胎冠两侧公共的弧，不用包围盒猜测轮径或轮向。"""
    _, d = _bounds(part)
    h = part.xyz[:, 1].astype(float)
    if not (
        64 <= len(h) <= 1024
        and 0.065 * length < d[1] < 0.15 * length
        and np.all((d[::2] > 0.62 * d[1]) & (d[::2] < 1.55 * d[1]))
        and not _STATIC.search(part.label)
        and "TEXCOORD_0" not in part.arrays
    ):
        return
    cap = h > 0.9 * d[1]
    if not 8 <= cap.sum() <= 64 or ((h > 0.44 * d[1]) & ~cap).any():
        return
    bottom = h[cap].min()
    corners = part.xyz[abs(h - bottom) < 0.002 * d[1], ::2].astype(float)
    if len(corners) != 8:
        return
    pivot = corners.mean(0)
    # 斜放的倒角矩形。核实两组对边、安装面与上方固定垫板，再沿短边找轴线。
    vec = corners - pivot
    ordered = vec[np.argsort(np.arctan2(vec[:, 1], vec[:, 0]))]
    edges = np.roll(ordered, -1, axis=0) - ordered
    spans = np.linalg.norm(edges, axis=1)
    if (
        spans.min() < 0.04 * d[1]
        or spans.max() < 0.6 * d[1]
        or np.max(abs(ordered[:4] + ordered[4:])) > 0.004 * d[1]
    ):
        return
    along = edges[spans.argmax()] / spans.max()
    across = along[::-1] * [-1, 1]
    x, z = ((part.xyz[:, ::2] - pivot) @ np.column_stack((across, along))).T
    if np.mean(z[h < 0.055 * d[1]]) < 0:
        along, z = -along, -z
    faces = part.faces
    cross = (h[faces].max(1) < 0.44 * d[1]) & (x[faces].min(1) < -0.095 * d[1]) & (x[faces].max(1) > 0.095 * d[1])
    idx = np.unique(faces[cross])
    if len(idx) < 14:
        return
    y, a = h[idx], z[idx]
    mat = np.column_stack((2 * y, 2 * a, np.ones(len(idx))))
    (cy, trail, k), _, rank, _ = np.linalg.lstsq(mat, y * y + a * a, rcond=None)
    if rank != 3 or k + cy * cy + trail * trail <= 0:
        return
    r = float(np.sqrt(k + cy * cy + trail * trail))
    if not (
        0.025 * length < r < 0.055 * length
        and abs(cy - r) < 0.008 * r
        and 0.35 * r < trail < 0.74 * r
        and 2.61 * r < bottom < 2.70 * r
        and np.max(abs(np.hypot(y - cy, a - trail) - r)) < 0.008 * r
        and np.ptp(abs(x[idx])) < 0.012 * r
        and 0.30 * r < abs(x[idx]).mean() < 0.42 * r
        and abs(np.ptp(x[cap]) / r - 2.23) < 0.1
        and abs(np.ptp(z[cap]) / r - 2.89) < 0.1
    ):
        return
    shoulders = x[h < 0.57 * r]
    if not len(shoulders) or not (
        0.6 * r < shoulders.max() < 0.71 * r and abs(shoulders.max() + shoulders.min()) < 0.04 * r
    ):
        return
    for s in (-1, 1):
        side = x[idx] * s > 0
        if y[side].min() > 0.023 * r or y[side].max() < 0.91 * r or np.ptp(a[side]) < 1.25 * r:
            return
    matches = [
        q
        for q, b in seats
        if q.material == part.material
        and np.linalg.norm(b[::2] - pivot) < 0.025 * r
        and 2.91 * r < q.xyz[:, 1].min() < 3.07 * r
        and np.linalg.norm(np.ptp(q.xyz[:, ::2], axis=0) - d[::2]) < 0.025 * r
    ]
    if len(matches) != 1:
        return
    wheel = Tire(
        np.array([pivot[0], r, pivot[1] - trail]),
        r,
        float(np.ptp(shoulders)),
        part.label,
        [],
        [],
        roller_material=part.material,
        trail=float(trail),
        initial=float(np.arctan2(*-along)),
        kingpin=float(pivot[0]),
    )
    return wheel, _plate(part, corners, bottom, float(matches[0].xyz[:, 1].min()))


def restore_singles(body, drives, length):
    if not _central_pair(drives, length):
        return
    near = [p for p in body if p.xyz[:, 1].min() < 0.001 * length]
    if len(near) != 4 or len({p.material for p in near}) != 1 or near[0].material is None:
        return
    seats = [(p, _bounds(p)[0]) for p in body if 8 <= len(p.xyz) <= 256 and not _STATIC.search(p.label)]
    items = [_single(p, seats, length) for p in near]
    if not all(items):
        return
    wheels, plates = zip(*items)
    xz = np.array([(t.center[0], t.center[2] + t.trail) for t in wheels])
    dims = np.array([(t.radius, t.thickness, t.trail) for t in wheels])
    r = wheels[0].radius
    if (
        len({tuple(np.sign(v)) for v in xz}) != 4
        or np.ptp(abs(xz), axis=0).max() > 0.04 * r
        or np.ptp(dims, axis=0).max() > 0.028 * r
        or min(abs(xz[:, 0])) < 2.3 * r
        or min(abs(xz[:, 1])) < 0.26 * length
        or not 0.35 * drives[0].radius < r < 0.62 * drives[0].radius
    ):
        return
    replace = {id(p): q for p, q in zip(near, plates)}
    return list(wheels), [replace.get(id(p), p) for p in body]


def restore(body, contact, drives, length):
    if (
        len(contact) != 5
        or not _central_pair(drives, length)
        or len({p.material for p in contact}) != 1
        or any(p.material is None or _STATIC.search(p.label) or not 64 <= len(p.xyz) <= 4096 for p in contact)
    ):
        return
    strips = [p for p in contact if np.ptp(p.xyz[:, 2]) < 0.21 * np.ptp(p.xyz[:, 1])]
    if len(strips) != 1:
        return
    strip = strips[0]
    c, d = _bounds(strip)
    r = float(d[1]) / 2.0
    if not (
        0.02 * length < r < 0.055 * length
        and 0.32 * drives[0].radius < r < 0.59 * drives[0].radius
        and 0.18 * r < d[2] < 0.25 * r
        and abs(d[0] - 2 * r) < 0.016 * r
        and abs(c[1] - r) < 0.004 * r
    ):
        return
    v = (strip.xyz - c) / r
    if not all(_ring(v[v[:, 2] * sign > 0.071, :2], 1.0, 0.012) for sign in (-1, 1)):
        return
    seats = []
    for p in body:
        if not 56 <= len(p.xyz) <= 4096 or _STATIC.search(p.label):
            continue
        q, d = _bounds(p)
        if (
            abs(q[2]) > 0.25 * length
            and abs(q[0]) > 0.05 * length
            and abs(d[0] - d[2]) < 0.04 * r
            and 2.58 * r < d[0] < 2.75 * r
            and 0.78 * r < d[1] < 1.04 * r
        ):
            seats.append((p, q))
    if len(seats) != 4:
        return
    pivots = [_seat(p, seats, r) for p in contact if p is not strip]
    if any(q is None for q in pivots):
        return
    xz = np.array(pivots)[:, ::2]
    if (
        len({tuple(np.sign(x)) for x in xz}) != 4
        or np.ptp(abs(xz), axis=0).max() > 0.025 * r
        or np.abs(xz[:, 0]).min() < 1.97 * r
    ):
        return
    nearest = min(pivots, key=lambda q: np.linalg.norm((c - q)[::2]))
    signed, _, delta = nearest - c
    trail, offset = abs(float(signed)), abs(float(delta))
    # 胎冠沿 Z 方向，唯一残留的滚轮横置。由轮心到上座的偏移分出拖距与半轮距。
    if not (0.50 * r < trail < 0.565 * r and 0.402 * r < offset < 0.45 * r):
        return
    restored = []
    for i, q in enumerate(pivots):
        yaw = float(np.copysign(pi / 2, signed)) if q is nearest else 0.0
        for sign in (1, -1):
            center = np.array([q[0] + sign * offset, r, q[2] - trail])
            restored.append(
                Tire(
                    center,
                    r,
                    2 * offset - 0.053 * r,
                    f"caster_{i}",
                    [],
                    [],
                    roller_material=strip.material,
                    trail=trail,
                    initial=yaw,
                )
            )
    return restored


def collar(mesh, tire, pivot):
    """固定外圈接原上座，转盘与内轴滑动配合，允许车身微幅俯仰。"""
    r = tire.radius
    a = np.arange(72) * 2 * pi / 72
    x, z = pivot, tire.center[2] + tire.trail
    for mat, profile in (
        ("Hub", [(2.67, 0.99), (2.39, 0.99), (2.36, 1.04), (2.36, 1.28), (2.4, 1.33), (2.70, 1.33), (2.70, 0.99)]),
        ("Recess", [(2.42, 0.951), (2.42, 1.0), (2.46, 1.0), (2.46, 0.951)]),
        ("Graphite", [(2.63, 0.224), (2.63, 0.98), (2.65, 1.02), (2.697, 1.1), (2.697, 0.224)]),
    ):
        y, rho = np.array(profile).T[:, :, None] * r
        mesh.rings(mat, np.stack([x + rho * np.cos(a), y + 0 * a, z - rho * np.sin(a)], -1))


def bracket(tire, pivot):
    """单轮和双联轮共用转盘结构，通轴与外置支臂随主销回转，轮胎各自滚动。"""
    r = tire.radius
    half = abs(tire.center[0] - pivot) + tire.thickness / 2
    mesh = drive_geometry._Mesh()
    side = half + 0.12 * r
    z = -tire.trail
    mesh.revolve("Graphite", [(-side, 0.16 * r), (side, 0.16 * r)], 48, (0, 0, z))
    for sign in (-1, 1):
        x = side * sign
        mesh.block("Hub", (x, 0.52 * r, z), (0.128 * r, 1.42 * r, 0.48 * r), 0.052 * r)
        mesh.block("Hub", (x, 1.157 * r, z / 2), (0.128 * r, 0.202 * r, abs(z) + 0.48 * r), 0.056 * r)
        mesh.revolve(
            "Satin",
            [(0.055 * r, 0.23 * r), (0.107 * r, 0.23 * r), (0.12 * r, 0.17 * r), (0.12 * r, 0.009 * r)],
            36,
            (x, 0, z),
            sign,
        )
        mesh.revolve(
            "Graphite", [(0.116 * r, 0.172 * r), (0.193 * r, 0.158 * r), (0.199 * r, 0.001 * r)], 6, (x, 0, z), sign
        )
    mesh.block("Hub", (0, 1.164 * r, 0), (2 * side, 0.185 * r, 0.47 * r), 0.046 * r)
    a = np.arange(64) * 2 * pi / 64
    for name, profile in (
        ("Graphite", [(1.223, 0.74), (1.26, 0.82), (1.37, 0.82), (1.40, 0.75)]),
        (
            "Satin",
            [
                (1.39, 0.74),
                (1.42, 0.91),
                (1.44, 0.925),
                (1.52, 0.925),
                (1.549, 0.88),
                (1.549, 0.20),
                (1.804, 0.20),
                (1.812, 0.009),
            ],
        ),
    ):
        y, rho = np.array(profile).T[:, :, None] * r
        mesh.rings(name, np.stack([rho * np.cos(a), y + 0 * a, -rho * np.sin(a)], -1))
    return mesh
