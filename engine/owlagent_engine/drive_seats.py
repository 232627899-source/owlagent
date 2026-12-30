"""差速轮内侧的同轴紧固件。只使用原件中的同心螺栓阵列与实测安装平面。"""

from __future__ import annotations

import numpy as np

from . import drive_geometry as geometry
from .wheel_wells import _covered_area


def _studs(t, body, sign):
    ring = []
    dims = []
    half = t.thickness / (2 * t.radius)
    for p in body:
        if p.label != t.label or not 12 <= len(p.xyz) <= 600:
            continue
        lo, hi = p.extent()
        x, y, z = ((lo + hi) * 0.5 - t.center) / t.radius
        dx, dy, dz = (hi - lo) / t.radius
        rho = np.hypot(y, z)
        if (
            0.065 < dx < 0.45
            and 0.025 < dy < 0.16
            and abs(dz - dy) < 0.015
            and 0.38 < rho < 0.82
            and abs(sign * x - half - dx / 2) < 0.065
        ):
            ring.append(p)
            dims.append([sign * x, dx, dy, rho, np.arctan2(y, z)])
    if not 6 <= len(ring) <= 12:
        return
    values = np.array(dims)
    angles = np.sort(values[:, -1])
    span = np.diff(angles, append=angles[0] + np.pi * 2)
    if np.ptp(values[:, :4], axis=0).max() > 0.01 or span.min() < 0.29:
        return
    if np.ptp(span) > 0.036:
        # 有些原轮毂跳过与十字辐条相接的孔位。只允许短螺钉落在同一个等分圆上。
        steps = span / span.min()
        if values[:, 1].max() >= 0.12 or steps.max() > 2.04 or np.max(abs(steps - np.rint(steps))) > 0.03:
            return
    return ring, values[:, :4].mean(axis=0)


def _ceiling(body, t, sign, mid, front, rear, radius):
    # 逐面排除已有减速箱、轴承盖和支架。只有原底板在横梁上方连续时才补座。
    if sum(len(p.faces) for p in body) > 450000:
        return
    planes = {}
    size = np.array([0.092, 0.2])
    for p in body:
        tri = ((p.xyz - t.center) / t.radius * (sign, 1, 1))[p.faces]
        a, b = tri.min(1), tri.max(1)
        near = (b[:, 0] > front) & (a[:, 0] < rear) & (a[:, 2] < radius) & (b[:, 2] > -radius)

        def occupied(x0, x1, r):
            return np.any(
                (b[:, 0] > x0) & (a[:, 0] < x1) & (a[:, 2] < r) & (b[:, 2] > -r) & (a[:, 1] < r) & (b[:, 1] > -r)
            )

        if (
            occupied(0.01, front, 0.18)
            or occupied(front - 0.035, front, 0.315)
            or occupied(front, rear + 0.034, radius)
        ):
            return
        for face in tri[near & (a[:, 1] > 0.8) & (a[:, 1] < 1.29) & (b[:, 1] - a[:, 1] < 0.001)]:
            level = round(float(face[0, 1]), 4)
            planes.setdefault(level, []).append(face[:, ::2] - (mid, 0))
    for level, faces in sorted(planes.items()):
        # 重复或双面的半块底板不能按面积相加冒充完整承重面。
        if len(faces) > 1024:
            return
        if all(
            _covered_area([face - q for face in faces], size / 2) > 0.992 * np.prod(size)
            for q in size * 0.5 * np.array([[-1, -1], [-1, 1], [1, 1], [1, -1]])
        ):
            return level


def fit(body, t, materials):
    r = float(t.radius)
    if (
        not t.rollers
        or t.trail
        or t.kingpin is not None
        or t.carrier
        or t.roller_material is not None
        or abs(t.center[0]) < 1.6 * r
    ):
        return False
    sign = -np.sign(t.center[0])
    group = _studs(t, body, sign)
    if group is None:
        return False
    pins, (mid, width, diameter, pitch) = group
    others = [p for p in body if all(p is not pin for pin in pins)]
    if not others:
        return False
    wheel = (np.vstack([p.xyz for p in t.rollers]) - t.center) / r
    depth = sign * wheel[:, 0]
    radial = np.linalg.norm(wheel[:, 1:], axis=1)
    if width < 0.12:
        # 短螺钉嵌在轮毂的原孔位里，与轮圈同转。
        if np.any((abs(radial - pitch) < diameter) & (abs(depth - mid) < width / 2)):
            t.rollers.extend(pins)
            body[:] = others
        return False
    front = mid - width * 0.5 + diameter * 0.55
    rear = mid + width * 0.5 + 0.024
    edge = pitch + 0.82 * diameter
    # 完整的内凹轮心，螺帽外有径向余量，轴套和胎壁之间有间隙。
    if (
        width < 0.21
        or edge > 0.76
        or front < depth.max() + 0.026
        or not (radial < 0.24).any()
        or depth[radial < 0.24].max() > 0.003
        or depth[radial < edge + 0.015].max() > mid - width * 0.5 - 0.024
    ):
        return False
    level = _ceiling(others, t, sign, mid, front, rear, edge)
    if level is None or level - edge < 0.275 or mid - depth.max() < 0.12:
        return False
    _bearing(t, materials, others, pins, level, mid, pitch, edge, front, rear, sign)
    body[:] = others
    return True


def _bearing(t, materials, body, pins, level, mid, pitch, edge, front, rear, sign):
    r = t.radius
    mesh = geometry._Mesh()

    def band(mat, profile):
        mesh.revolve(mat, [(x * r, y * r) for x, y in profile], 88, t.center, sign)

    # 原螺栓的杆身埋入法兰。轴套随主销和悬挂运动，轮毂绕轴套转动。
    band(
        "Hub",
        [
            (front, 0.16),
            (front, edge - 0.028),
            (front + 0.015, edge),
            (rear - 0.022, edge),
            (rear, edge - 0.03),
            (rear, 0.001),
        ],
    )
    band("Seal", [(0.012, 0.001), (0.012, 0.155), (0.03, 0.176), (front + 0.003, 0.176)])
    band("Satin", [(front - 0.034, 0.18), (front - 0.03, 0.275), (front - 0.02, 0.312), (front + 0.002, 0.315)])
    band("Graphite", [(rear - 0.003, pitch - 0.081), (rear + 0.013, pitch - 0.10), (rear + 0.013, 0.001)])
    band("Satin", [(rear + 0.012, 0.286), (rear + 0.022, 0.262), (rear + 0.022, 0.247), (rear + 0.012, 0.239)])
    band("Hub", [(rear + 0.011, 0.215), (rear + 0.032, 0.192), (rear + 0.032, 0.001)])
    # 紧固件背面的压圈沿用原件孔位。
    for pin in pins:
        center = sum(pin.extent()) * 0.5
        center[0] = t.center[0] + r * sign * rear
        for mat, profile, cuts in (
            ("Recess", [(-0.014, 0.054), (0.006, 0.052), (0.006, 0.011)], 24),
            ("Satin", [(0.004, 0.04), (0.01, 0.035), (0.01, 0.023)], 24),
            ("Graphite", [(0.008, 0.026), (0.011, 0.022), (0.011, 0.001)], 6),
        ):
            mesh.revolve(mat, [(x * r, y * r) for x, y in profile], cuts, center, sign)
    # 两个导柱插入固定在车底的空心套筒，保留车身俯仰和侧倾所需的行程。
    from .vehicle_import import Part

    t.carrier.extend(pins)
    top = geometry._Mesh()
    top.block(
        "Seal",
        t.center + r * np.array([sign * mid, level - 0.022, 0]),
        r * np.array([0.184, 0.044, 0.41]),
        0.009 * r,
    )
    for z in (-0.111, 0.111):
        rod, sleeve = geometry._Mesh(), geometry._Mesh()
        rod.revolve("Satin", [(edge * 0.83, 0.049), (level - 0.098, 0.049), (level - 0.094, 0.001)], 24)
        sleeve.revolve(
            "Hub",
            [
                (level - 0.044, 0.067),
                (level - 0.212, 0.067),
                (level - 0.212, 0.079),
                (level - 0.204, 0.087),
                (level - 0.04, 0.087),
            ],
            32,
        )
        for piece, dest in ((rod, t.carrier), (sleeve, body)):
            arrays, faces, index = next(piece.parts(materials))
            for k, v in arrays.items():
                arrays[k] = v[:, [2, 0, 1]]
            arrays["POSITION"] *= r
            arrays["POSITION"] += t.center + r * np.array([sign * mid, 0, z])
            dest.append(Part("Sliding mount", arrays, faces, index, materials[index]["name"]))
    for builder, dest in ((mesh, t.carrier), (top, body)):
        for arrays, faces, index in builder.parts(materials):
            dest.append(Part("Inner bearing seat", arrays, faces, index, materials[index]["name"]))
