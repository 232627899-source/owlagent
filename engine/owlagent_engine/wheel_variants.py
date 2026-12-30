"""只有轮体、支座和转轴提供独立证据，才拆解合并的原件或去除 CAD 重复姿态。"""

from __future__ import annotations

import numpy as np

from . import vehicle_import as src
from .wheel_islands import _align, _bounds, _islands, _pair


def _packed_axle(parts, drive, length):
    """偏置驱动轮的对侧可能是完整的双联脚轮和一层回转包络。按原网格索引保留贴图缝。"""
    touching = [p for p in parts if p.xyz[:, 1].min() < 0.0005 * length]
    if len(touching) != 2 or any(src._STATIC.search(p.label) for p in touching):
        return
    shell, assembly = sorted(touching, key=lambda p: len(p.xyz))
    if not 96 <= len(shell.xyz) <= 12000 or not 320 <= len(assembly.xyz) <= 42000:
        return
    center, size = _bounds(shell)
    r = 0.5 * size[1]
    other = drive.center * [-1, 1, 1]
    if (
        not 0.58 * drive.radius < r < 1.05 * drive.radius
        or abs(size[0] - size[2]) > 0.028 * r
        or not 2.15 * r < size[0] < 3.7 * r
        or np.linalg.norm((center - other)[::2]) > 0.04 * r
    ):
        return
    items = list(_islands(assembly, length, weld=False))
    low = [p for p in items if p.xyz[:, 1].min() < 0.012 * r]
    if not 4 < len(items) < 512 or len(low) != 2:
        return
    wheels = _pair(low, items, length, 0)
    if not wheels or not wheels[0].carrier:
        return
    base = np.mean([t.center for t in wheels], axis=0)
    base[2] += wheels[0].trail
    if np.linalg.norm((center - base)[::2]) > 0.04 * r or any(abs(t.radius - r) > 0.018 * r for t in wheels):
        return
    # 包络上下边应与两片胎面的真实回转半径吻合，不能把地脚或一块遮挡板当成辅助几何。
    points = np.vstack([t.rollers[0].xyz for t in wheels]) - base
    radii = np.linalg.norm(points[:, ::2], axis=1)
    v = shell.xyz - center
    for h in (-0.94, -0.7, 0.0, 0.7, 0.94):
        band = v[np.abs(v[:, 1] - h * r) < 0.105 * r]
        target = radii[np.abs(np.abs(points[:, 1]) - abs(h * r)) < 0.09 * r]
        if len(band) < 10 or not len(target):
            return
        angles = np.sort(np.arctan2(band[:, 0], band[:, 2]))
        if (
            np.diff(angles, append=angles[0] + 2 * np.pi).max() > 0.58
            or abs(np.linalg.norm(band[:, ::2], axis=1).max() - target.max()) > 0.138 * r
        ):
            return
    # 顶部安装法兰固定在车身，只有下方叉臂和轮轴跟随脚轮。
    fixed = [p for p in wheels[0].carrier if p.xyz[:, 1].min() > 2.38 * r]
    if fixed:
        theta = wheels[0].initial
        c, s = np.cos(theta), np.sin(theta)
        _align(fixed, base, np.array([[c, 0.0, -s], [0.0, 1.0, 0.0], [s, 0.0, c]], dtype="f"))
        ids = {id(p) for p in fixed}
        wheels[0].carrier[:] = [p for p in wheels[0].carrier if id(p) not in ids]
    taken = {id(p) for t in wheels for p in t.rollers + t.carrier}
    return wheels, [p for p in parts if p is not assembly and p is not shell] + [
        p for p in items if id(p) not in taken
    ]


def mixed(parts, tires, length):
    """两只固定承载轮、单侧舵轮与对侧双联脚轮组成的混合底盘。"""
    a, b, c = sorted(tires, key=lambda t: t.center[2])
    axle = 0.5 * (a.center[2] + b.center[2])
    if (
        axle > -0.15 * length
        or c.center[2] < 0.15 * length
        or abs(a.center[0] + b.center[0]) > 0.02 * a.radius
        or abs(a.center[2] - b.center[2]) > 0.04 * a.radius
        or abs(a.radius - b.radius) > 0.018 * a.radius
        or min(abs(a.center[0]), abs(c.center[0])) < 1.65 * a.radius
        or not 1.08 * a.radius < c.radius < 1.9 * a.radius
    ):
        return
    split = _packed_axle(parts, c, length)
    if not split:
        return
    casters, spare = split
    rollers = []
    for tire in (a, b, c):
        r = tire.radius
        hits = []
        for p in spare:
            q, d = _bounds(p)
            if (
                abs(q[0] - tire.center[0]) > 0.51 * tire.thickness
                or np.linalg.norm(q[1:] - tire.center[1:]) > 0.39 * r
            ):
                continue
            if (
                not src._STATIC.search(p.label)
                and abs(p.xyz[:, 0] - tire.center[0]).max() < 0.54 * tire.thickness
                and np.linalg.norm(p.xyz[:, 1:] - tire.center[1:], axis=1).max() < 0.91 * r
            ):
                hits.append(p)
        # 同心轮芯和外胎必须成对，分辨原件同位重复的两层胎面与轮芯。
        hubs = [
            p
            for p in hits
            if 0.94 * tire.thickness < np.ptp(p.xyz[:, 0]) < 1.05 * tire.thickness
            and np.linalg.norm(_bounds(p)[0] - tire.center) < 0.015 * r
            and 1.48 * r < np.ptp(p.xyz[:, 1]) < 1.78 * r
        ]
        if not 1 <= len(hubs) == len(tire.rollers) <= 2 or len(hits) > 96:
            return
        for group in (tire.rollers, hubs):
            if len(group) > 1 and (
                group[0].material != group[1].material
                or np.max(np.abs(np.array(group[0].extent()) - np.array(group[1].extent()))) > 0.019 * r
            ):
                return
        drop = {id(p) for p in hubs if p is not max(hubs, key=lambda p: len(p.xyz))}
        rollers.append((tire, hits, drop))
    r = c.radius
    motor = []
    seats = []
    for p in spare:
        q, d = _bounds(p)
        x, y, z = (q - c.center) / r
        x *= np.sign(c.center[0])
        if 0.46 < x < 1.46 and -0.61 < y < 0.62 and abs(z) < 0.66 and max(d) < 1.82 * r:
            motor.append(p)
        if (
            np.hypot(x, z) < 0.035
            and 1.27 < y < 1.74
            and d[1] < 0.27 * r
            and abs(d[0] - d[2]) < 0.015 * r
            and d[0] > 0.70 * r
        ):
            seats.append(p)
    if (
        len(seats) < 2
        or not 2 <= len(motor) < 150
        or sum(np.ptp(p.xyz[:, 0]) > 0.85 * r and np.ptp(p.xyz[:, 1]) > 1.5 * r for p in motor) != 1
    ):
        return
    taken = {id(p) for p in motor}
    if any(id(h) in taken for _, hits, _ in rollers for h in hits):
        return
    for tire, hits, drop in rollers:
        taken.update(id(p) for p in hits)
        tire.rollers[:] = [max(tire.rollers, key=lambda p: len(p.xyz))] + [p for p in hits if id(p) not in drop]
    for tire in a, b:
        tire.label = "承载轮"
    c.carrier.extend(motor)
    c.kingpin = float(c.center[0])
    return casters, [p for p in spare if id(p) not in taken], float(axle)


def _turn_axis(p, reference, length):
    """同位置的另一个网格需能沿某一水平方向还原成等宽、同径的完整轮圈。"""
    v = p.xyz - reference.center
    r = reference.radius
    if not 80 <= len(v) <= 5000 or abs(np.ptp(v[:, 1]) - 2 * r) > 0.035 * r:
        return
    xz = v[:, ::2]
    angles = np.linspace(0.0, np.pi, 181)
    for delta in (1.0, 0.04):
        widths = np.ptp(xz[:, 0, None] * np.cos(angles) + xz[:, 1, None] * np.sin(angles), axis=0)
        i = int(np.argmin(widths))
        angle = angles[i]
        angles = angle + np.deg2rad(np.linspace(-delta, delta, 51))
    if not 0.31 < angle < np.pi - 0.31 or abs(widths[i] - reference.thickness) > 0.027 * r:
        return
    c, s = np.cos(angle), np.sin(angle)
    basis = np.array([[c, 0.0, -s], [0.0, 1.0, 0.0], [s, 0.0, c]], dtype="f")
    q = src.Part(p.label, {"POSITION": v @ basis + reference.center}, p.faces, p.material, p.mat_name)
    tire = src._tire(q, length)
    if tire is None or abs(tire.radius - r) > 0.015 * r:
        return
    center = (tire.center - reference.center) @ basis.T + reference.center
    if np.linalg.norm(center - reference.center) > 0.16 * r:
        return
    return basis, center, tire.radius


def separate_pose(body, tires, contact, length):
    """有些分件车同时导出直行示意轮和带减速器的转向姿态，两个轮胎在同一位置交叠。"""
    drives = [
        t for t in tires if not t.trail and abs(t.center[0]) < 0.22 * t.radius and t.center[2] < -0.16 * length
    ]
    if len(drives) != 1 or len(contact) != 1:
        return False
    wheel = drives[0]
    ghost = wheel.rollers[0]
    tread = contact[0]
    if (
        tread.label != ghost.label
        or tread.material != ghost.material
        or src._STATIC.search(tread.label)
        or wheel.carrier
        or len(tires) < 3
        or not 0.45 * wheel.radius < wheel.thickness < 1.09 * wheel.radius
    ):
        return False
    result = _turn_axis(tread, wheel, length)
    if result is None:
        return False
    basis, center, r = result
    # 先分别找到原直行轮的端盖、另一姿态的同心轮辋、减速器和上方主销，缺一不可。
    covers = []
    rims = []
    motors = []
    pins = []
    moving = []
    bracket = []
    for p in body + wheel.rollers[1:]:
        if p is tread or p.label != tread.label or p.material != tread.material:
            continue
        q, d = _bounds(p)
        dx, dy, dz = (q - wheel.center) / r
        if abs(dx) > 1.35 or abs(dz) > 1.4 or not -0.96 < dy < 1.75 or d.max() > 2.56 * r:
            continue
        w, h, depth = d / r
        if (
            0.18 < abs(dx) < 0.52
            and np.hypot(dy, dz) < 0.03
            and w < 0.11
            and 1.0 < h < 1.62
            and abs(depth - h) < 0.036
            and len(p.xyz) > 60
        ):
            covers.append(p)
            continue
        if (
            np.hypot(dx, dz) < 0.12
            and 1.0 < dy < 1.59
            and 0.2 < w < 0.54
            and abs(depth - w) < 0.018
            and h < 0.25
            and len(p.xyz) >= 52
        ):
            pins.append(q)
        v = (p.xyz - center) @ basis / r
        x, y, z = (v.max(0) + v.min(0)) * 0.5
        w, h, depth = np.ptp(v, axis=0)
        if np.hypot(y, z) < 0.035 and w < 0.14 and 0.72 < h < 1.56 and abs(h - depth) < 0.045 and len(v) >= 40:
            rims.append(p)
        if (
            abs(z) < 0.05
            and 0.42 < abs(x) < 0.92
            and y > 0.23
            and v[:, 1].min() < -0.51
            and 1.75 < h < 2.6
            and 0.61 < w < 1.3
            and len(v) > 180
        ):
            motors.append(p)
        if np.abs(v[:, 0]).max() < 0.56 and np.linalg.norm(v[:, 1:], axis=1).max() < 0.79:
            moving.append(p)
        elif v[:, 1].min() < 1.38 and v[:, 1].max() < 1.49 and np.linalg.norm(v[:, ::2], axis=1).max() < 1.55:
            bracket.append(p)
    if len(pins) < 2 or len(rims) < 2 or len(covers) != 1 or len(motors) != 1 or len(bracket) > 384:
        return False
    pivot = np.median(pins, axis=0)
    if (
        np.ptp(np.asarray(pins)[:, ::2], axis=0).max() > 0.026 * r
        or abs((center - pivot) @ basis[:, 2]) > 0.018 * r
        or not any(motors[0] is p for p in bracket)
    ):
        return False
    owners = {id(p) for p in [tread, *moving, *bracket, *covers]}
    if any(id(p) not in owners for p in wheel.rollers[1:]):
        return False
    # 以真实上座为轴回正整个轮组，不能把斜置胎面直接绕车身 X 轴旋转。
    wheel.rollers[:] = [tread, *moving]
    wheel.carrier[:] = bracket
    wheel.center = (center - pivot) @ basis + pivot
    wheel.radius = float(r)
    wheel.kingpin = float(pivot[0])
    _align(wheel.rollers + bracket, pivot, basis)
    body[:] = [p for p in body if id(p) not in owners]
    return True


def bearing(tire, body):
    """偏置驱动的减速器和上座均存在，仅以实测的间隙补齐示意连接板和轴套。"""
    from .drive_geometry import _Mesh

    if tire.kingpin is None or not tire.carrier or tire.trail or not tire.center[0]:
        return
    sign = np.sign(tire.center[0])
    r = tire.radius
    top = max(float((p.xyz[:, 1].max() - tire.center[1]) / r) for p in tire.carrier)
    if not 1.038 < top < 1.12:
        return
    # 如果原件已有连接板，不叠加。高度均相对轮心，主销下沿决定板厚，上座下沿决定套长。
    pins, seats = [], []
    for p in body:
        lo, hi = (np.array(p.extent()) - tire.center) / r
        if hi[1] < top or lo[1] > 1.48 or (lo[::2] > 0.44).any() or (hi[::2] < -0.44).any():
            continue
        if lo[1] < top + 0.025:
            # 只看顶点可能漏掉贯穿连接区的长边或整块盖板。
            tri = (p.xyz[p.faces] - tire.center) / r
            a, b = tri.min(1), tri.max(1)
            if (
                (a[:, 1] < 1.35)
                & (b[:, 1] > top)
                & (a[:, ::2] < 0.42).all(1)
                & (b[:, ::2] > -0.42).all(1)
            ).any():
                return
            continue
        mid = (lo + hi) * 0.5
        d = hi - lo
        if np.linalg.norm(mid[::2]) > 0.034:
            continue
        if 0.35 < d[0] < 0.482 and 0.34 < d[2] < 0.485 and d[1] > 0.39 and 0.026 < lo[1] - top < 0.137:
            pins.append(lo[1])
        if 0.73 < d[0] < 0.95 and 0.73 < d[2] < 0.95 and 1.19 < lo[1] < 1.47:
            seats.append(lo[1])
    if len(pins) != 1 or not seats or min(seats) - pins[0] < 0.09:
        return
    foot, roof = pins[0], min(seats)
    mesh = _Mesh()
    mesh.block(
        "Hub",
        np.array([sign * 0.405, (top + foot) * 0.5, 0]) * r,
        np.array([1.55, foot - top, 0.815]) * r,
        0.019 * r,
    )
    # 同轴空套避开中间原有的主销，外圈做两道倒角。
    y, rho = (
        np.array(
            [
                (foot, 0.38),
                (foot + 0.018, 0.38),
                (foot + 0.035, 0.347),
                (roof - 0.021, 0.347),
                (roof, 0.326),
                (roof, 0.255),
                (foot, 0.255),
            ]
        ).T[:, :, None]
        * r
    )
    t = np.arange(64) * (2 * np.pi / 64)
    mesh.rings("Satin", np.stack([rho * np.cos(t), y + 0 * t, -rho * np.sin(t)], -1))
    for dz in (-0.32, 0.32):
        mesh.under_bolt(np.array([-sign * 0.26, top, dz]) * r, 0.83 * r)
    return mesh
