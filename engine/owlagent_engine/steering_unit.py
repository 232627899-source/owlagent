"""辨认按材质合并导出的后置转向驱动单元。壳体随立轴回转，轮辋随水平轴转动。"""

from __future__ import annotations

import numpy as np

from . import vehicle_import as source
from .wheel_islands import _align, _bounds, _islands


def _separate(body, tire, length):
    """部分导出器把车架、减速器和轮心螺栓合为一个网格，先按连通区域拆解。"""
    r = tire.radius
    pieces = []
    for p in body:
        if p.label == tire.label and len(p.xyz) > 100:
            lo, hi = p.extent()
            if (
                lo[1] < 2.48 * r
                and hi[2] >= tire.center[2] - r
                and lo[2] <= tire.center[2] + r
                and max(hi - lo) > 2.4 * r
            ):
                pieces.extend(_islands(p, length, static_height=2.5 * r))
                if len(pieces) > 8192:
                    return []
                continue
        pieces.append(p)
    return pieces


def _housing(part, tire):
    """单侧主壳罩住半轴，向上延伸至胎顶以上。要求轮轴附近有足够的圆弧。"""
    if (
        part.label != tire.label
        or len(part.xyz) < 120
        or source._STATIC.search(part.mat_name)
        or source._STATIC.search(part.label)
    ):
        return False
    r = tire.radius
    c, d = _bounds(part)
    x, y, z = (c - tire.center) / r
    w, h, l = d / r
    if not (
        0.58 < w < 2.1
        and 1.65 < h < 2.35
        and 1.3 < l < 1.9
        and abs(z) < 0.06
        and abs(x) < 1
        and 0.08 < y < 0.52
        and 0.03 < 1 + y - 0.5 * h < 0.44
        and y + 0.5 * h > 1.05
    ):
        return False
    yz = (part.xyz[:, 1:] - tire.center[1:]) / r
    ring = yz[np.linalg.norm(yz, axis=1) < 0.8]
    if len(ring) < 75:
        return False
    angles = np.sort(np.arctan2(ring[:, 0], ring[:, 1]))
    return np.diff(angles, append=angles[0] + 2 * np.pi).max() < 2.55


def _outside(part, tire):
    delta = (part.xyz - tire.center) / tire.radius
    half = 0.5 * tire.thickness / tire.radius
    return (
        abs(0.5 * (delta[:, 0].min() + delta[:, 0].max())) > half + 0.08
        and np.linalg.norm(delta[:, 1:], axis=1).max() < 0.89
    )


def _affinity(p, tire, case, bounds):
    """轮圈内的紧固件随轮转，壳体旁的轴端盖、螺丝和管夹随壳体偏转。"""
    r = tire.radius
    left, right, ceiling, depth = bounds
    c, d = _bounds(p)
    x, y, z = (c - tire.center) / r
    if (
        p.label != case.label
        or abs(x) > 1.62
        or abs(z) > 1.32
        or not -0.86 < y < ceiling
        or p.xyz[:, 1].min() < 0.045 * r
        or source._STATIC.search(p.mat_name)
    ):
        return
    radial = np.linalg.norm((p.xyz[:, 1:] - tire.center[1:]) / r, axis=1).max()
    if radial < 1.012 and abs(x) < 0.5 * tire.thickness / r + 0.035 and d[0] < 1.24 * tire.thickness:
        return "rotor"
    over = max(left - x, x - right)
    if (
        over < 0.33
        and (over < 0.13 or abs(x) < 1.13 or d[0] > 0.20 * r)
        and radial < 0.85
        and abs(x) > 0.5 * tire.thickness / r
        and d[0] < r
        and (over < 0.075 or max(d) > 0.05 * r)
    ):
        if over > 0.12 and abs(y) + abs(z) > 0.27:
            return
        return "support"
    if y > 1.15 and np.hypot(x, z) < 1.14 and abs(x) < 1.06 and max(d) < 0.34 * r:
        return "support"
    if over < 0.14 and radial < 1.75 and abs(x) < 1.25 and max(d) < 1.95 * r and abs(z) < depth:
        return "support"
    if (
        depth > 1.15
        and y > 1.0
        and abs(x) < 0.52
        and max(d[::2]) < 2.6 * r
        and min(d[::2]) > 2.1 * r
        and d[1] < 0.15 * r
    ):
        return "support"


def _bearing(parts, tire):
    """轴顶圆盘的圆心可验证转向立轴相对轮胎中心的横向偏心。"""
    rings = []
    r = tire.radius
    for p in parts:
        if len(p.xyz) < 50 or p.label != tire.label:
            continue
        c, d = _bounds(p)
        x, y, z = (c - tire.center) / r
        if not (
            0.97 < y < 2.12
            and abs(x) < 0.2
            and abs(z) < 0.025
            and 0.49 * r < d[0] < 2.4 * r
            and abs(d[0] - d[2]) < 0.03 * r
            and d[1] < 0.25 * r
        ):
            continue
        edge = (p.xyz[:, ::2] - c[::2]) / (0.5 * d[0])
        rad = np.linalg.norm(edge, axis=1)
        arc = edge[rad > 0.94]
        if len(arc) < 12 or rad.max() > 1.07:
            continue
        a = np.sort(np.arctan2(arc[:, 0], arc[:, 1]))
        if np.diff(a, append=a[0] + 2 * np.pi).max() < 0.8:
            rings.append((x, y, d[0] / r))
    if not rings or (len(rings) == 1 and rings[0][2] < 1.4) or np.ptp([x for x, _, _ in rings]) > 0.04:
        return 0.0
    return float(np.median([x for x, _, _ in rings]))


def _indexed_drive(tire, length):
    """拆出舵机同一材质中的轮毂螺栓。以整圈螺栓的中心校正减速器，保持原件转盘的安装位置。"""
    if (
        tire.trail
        or tire.kingpin is not None
        or len(tire.carrier) != 1
        or len(tire.rollers) < 2
        or tire.carrier[0].label != tire.label
        or "驱动轮总成" not in tire.label
    ):
        return False
    r = tire.radius
    if not 0.55 * r < tire.thickness < r or abs(tire.center[0]) > 0.25 * r or len(tire.carrier[0].xyz) > 32000:
        return False
    group = list(_islands(tire.carrier[0], length))
    if not 8 <= len(group) <= 512:
        return False
    bolts, plates = [], []
    for p in group:
        c, size = _bounds(p)
        x, y, z = (c - tire.center) / r
        a, b, h = size / r
        if (
            0.15 < abs(x) < 0.46
            and 0.18 < a < 0.31
            and 0.08 < b < 0.15
            and abs(b - h) < 0.012
            and 0.16 < np.hypot(y, z) < 0.57
            and len(p.xyz) >= 32
        ):
            bolts.append((x, y, z))
        if (
            abs(x) < 0.2
            and abs(z) < 0.027
            and 1.35 < y < 2.25
            and 1.44 < a < 2.25
            and abs(a - h) < 0.02
            and b < 0.08
            and len(p.xyz) > 100
        ):
            radial = np.linalg.norm(p.xyz[:, ::2] - c[::2], axis=1)
            if radial.max() < 0.535 * size[0] and np.count_nonzero(radial > 0.46 * size[0]) >= 15:
                plates.append((p, float(c[0])))
    if len(plates) != 1 or not 4 <= len(bolts) <= 10:
        return False
    circle = np.array(bolts)
    middle = circle.mean(axis=0)
    yz = circle[:, 1:] - middle[1:]
    radius = np.linalg.norm(yz, axis=1)
    steps = np.sort(np.arctan2(yz[:, 0], yz[:, 1]))
    spacing = np.diff(steps, append=steps[0] + 2 * np.pi)
    if (
        np.ptp(circle[:, 0]) > 0.016
        or np.linalg.norm(middle[1:]) > 0.13
        or np.ptp(radius) > 0.012
        or not 0.28 < radius.mean() < 0.45
        or np.ptp(spacing) > 0.09
    ):
        return False
    # 螺母、垫圈和中心盖可能又分成数片。按减速器外侧端面与安装半径成组保留。
    plate, pivot = plates[0]
    direction = np.sign(middle[0])
    hub, housing = [], []
    for part in group:
        if part is plate:
            continue
        xyz = (part.xyz - tire.center) / r
        side = xyz[:, 0] * direction
        radius = np.linalg.norm(xyz[:, 1:] - middle[1:], axis=1)
        if side.min() > 0.105 and side.max() < 0.54 and radius.max() < 0.59:
            hub.append(part)
        else:
            housing.append(part)
    if not housing or len(hub) < len(bolts):
        return False
    offset = middle[1:] * r
    if min(p.xyz[:, 1].min() for p in housing) - offset[0] < 0.085 * r:
        return False
    # 转盘与车架贴合，壳体的输出轴和轮轴必须同心。轮辋厚度不同，紧固件沿轴向对齐。
    shrink = min(1.0, tire.thickness / (0.755 * r))
    for p in hub + housing:
        p.xyz[:, 1:] -= offset
    for p in hub:
        p.xyz[:, 0] = tire.center[0] + (p.xyz[:, 0] - tire.center[0]) * shrink
    tire.rollers.extend(hub)
    tire.kingpin = pivot
    tire.carrier[:] = housing + [plate]
    return True


def attach(body, tires, length):
    for candidate in tires:
        if _indexed_drive(candidate, length):
            return True
    candidates = [
        t
        for t in tires
        if abs(t.center[0]) < 0.2 * t.radius
        and t.center[2] < -0.12 * length
        and not t.trail
        and not t.carrier
        and t.rollers
        and t.radius > 0.043 * length
    ]
    if len(candidates) != 1:
        return
    tire = candidates[0]
    parts = _separate(body, tire, length)
    cases = [p for p in parts if _housing(p, tire)]
    if len(cases) != 1:
        return
    case = cases[0]
    fixed = [case]
    rotors = [tire.rollers[0]]
    for p in tire.rollers[1:]:
        (fixed if _outside(p, tire) else rotors).append(p)
    r = tire.radius
    ends = [(p.xyz[:, 0] - tire.center[0]) / r for p in fixed]
    left = min(-0.5, min(q.min() for q in ends))
    right = max(0.5, max(q.max() for q in ends))
    ceiling = (case.xyz[:, 1].max() - tire.center[1]) / r + 0.085
    bounds = left, right, ceiling, min(1.33, max(-left, right) + 0.12)
    rest = []
    for p in parts:
        if p is case:
            continue
        location = _affinity(p, tire, case, bounds)
        if location == "rotor":
            rotors.append(p)
        elif location == "support":
            fixed.append(p)
        else:
            rest.append(p)
    if len(rotors) < 2 or not rest or len(fixed) > 768 or len(rotors) > 768:
        return
    tire.kingpin = float(tire.center[0] + _bearing(parts, tire) * r)
    tire.carrier.extend(fixed)
    tire.rollers[:] = rotors
    body[:] = rest


def _axle(parts, group):
    """从同轴轮辋和轴承位置区分舵轮驱动单元与偏置随动轮，缺少任一关键证据时不拆。"""
    c = np.mean([t.center for t in group], axis=0)
    r = np.mean([t.radius for t in group])
    half = max((abs(t.center[0] - c[0]) + 0.5 * t.thickness) / r for t in group)
    hubs, arms, shaft, seats, motor, deck = [], [], [], [], [], []
    for p, mid, size in parts:
        x, y, z = (mid - c) / r
        if abs(x) > 2 or abs(z) > 1.2 or not -0.14 < y < 1.8 or len(p.xyz) < 16:
            continue
        w, h, d = size / r
        if abs(x) < 0.06 and 1.0 < y < 1.75:
            if 0.83 < w < 2.35 and h < 0.34 and abs(w - d) < 0.06 and len(p.xyz) >= 36:
                edge = np.linalg.norm((p.xyz[:, ::2] - mid[::2]) / (0.5 * size[0]), axis=1)
                if np.count_nonzero(edge > 0.89) > 16 and edge.max() < 1.1:
                    seats.append((p, z, y))
            if w < 2 * half + 0.35 and h < 0.23 and 0.33 < d < 1.5:
                deck.append((p, z, y))
        if abs(y) < 0.06 and abs(z) < 0.06 and abs(d - h) < 0.09:
            if 1.05 < h < 1.68 and len(p.xyz) > 38:
                t = min(group, key=lambda a: abs(a.center[0] - mid[0]))
                if abs(t.center[0] - mid[0]) < 0.05 * r and 0.70 * t.thickness < size[0] < 1.04 * t.thickness:
                    hubs.append((t, p))
            elif abs(x) < 0.06 and 1.97 * half < w < 2 * half + 0.55 and 0.16 < h < 0.61 and len(p.xyz) > 20:
                shaft.append(p)
            elif len(group) == 1 and 0.23 < h < 1.1 and 0.07 < w < 0.92 and half - 0.035 < abs(x) - w / 2 < 1.8:
                motor.append((p, x, w))
        if (
            half - 0.025 < abs(x) - 0.5 * w < half + 0.17
            and w < 0.24
            and 0.9 < h < 1.9
            and 0.33 < d < 1.83
            and y - 0.5 * h < 0.16
            and y + 0.5 * h > 1.0
        ):
            arms.append((p, x))
        elif (
            half < abs(x) < 1
            and 0.32 < w < 0.75
            and 0.47 < h < 0.81
            and 0.41 < d < 0.83
            and 0.64 < y < 0.86
            and abs(z) < 0.06
        ):
            arms.append((p, x))
    if len(seats) != 1 or len(shaft) != 1 or len(hubs) != len(group) or len({id(t) for t, p in hubs}) != len(group):
        return
    if len(arms) != 2 or arms[0][1] * arms[1][1] >= 0:
        return
    seat, offset, height = seats[0]
    swivel = [p for p, _ in arms] + shaft
    if abs(offset) < 0.04 and len(group) == 1:
        if len(motor) < 2 or len(motor) > 4 or len({np.sign(x) for _, x, _ in motor}) != 1:
            return
        end = half
        for p, x, width in sorted(motor, key=lambda a: abs(a[1])):
            if abs(abs(x) - width * 0.5 - end) > 0.075:
                return
            end = abs(x) + width * 0.5
            swivel.append(p)
        swivel.append(seat)
    elif 0.31 < abs(offset) < 1.05 and not motor:
        plate = [p for p, z, y in deck if abs(z - offset) < 0.06 and y < height]
        if len(plate) != 1:
            return
        swivel.extend(plate)
    else:
        return
    return hubs, swivel, float(offset * r)


def opposed(body, tires, length):
    """对角布置舵轮与脚轮的低矮底盘。转向齿圈留在车架上，减速器和叉臂跟随主销。"""
    if not 4 <= len(tires) <= 8 or any(t.trail or t.carrier or len(t.rollers) != 1 for t in tires):
        return
    parts = []
    for p in body:
        if p.xyz[:, 1].min() < 3 * max(t.radius for t in tires):
            parts.extend(_islands(p, length))
        else:
            parts.append(p)
        if len(parts) > 4096:
            return
    inventory = [(p, *_bounds(p)) for p in parts]
    groups, used, pending = [], set(), list(tires)
    while pending:
        t = pending[0]
        axle = [
            u
            for u in pending
            if abs(u.center[2] - t.center[2]) < 0.04 * t.radius
            and abs(u.center[0] - t.center[0]) < 1.95 * t.radius
            and abs(u.radius - t.radius) < 0.035 * t.radius
        ]
        if not 1 <= len(axle) <= 2:
            return
        result = _axle(inventory, axle)
        if not result:
            return
        hubs, swivel, offset = result
        owners = {id(p) for p in swivel} | {id(p) for t, p in hubs}
        if used & owners:
            return
        used.update(owners)
        groups.append((axle, hubs, swivel, offset))
        pending = [u for u in pending if all(u is not q for q in axle)]
    driven = [group for group in groups if abs(group[-1]) < 0.04 * group[0][0].radius]
    if len(groups) != 4 or len(driven) != 2 or len(used) == len(parts):
        return
    a, b = (group[0][0].center for group in driven)
    if a[0] * b[0] >= 0 or a[2] * b[2] >= 0:
        return
    for i, (axle, hubs, swivel, offset) in enumerate(groups):
        for tire, hub in hubs:
            tire.rollers.append(hub)
        axle[0].carrier.extend(swivel)
        if abs(offset) < 0.04 * axle[0].radius:
            continue
        seat = np.mean([t.center for t in axle], axis=0)
        seat[2] += offset
        for tire in axle:
            if offset < 0:
                _align(tire.rollers + tire.carrier, seat, np.diag([-1.0, 1.0, -1.0]))
                tire.center[0] = 2 * seat[0] - tire.center[0]
                tire.initial = float(np.pi)
            tire.label = f"caster_axle_{i}"
            tire.center[2] = seat[2] - abs(offset)
            tire.trail = abs(offset)
            tire.kingpin = float(seat[0])
    body[:] = [p for p in parts if id(p) not in used]


def twins(body, tires, pivots, length):
    """简模把多副双联脚轮的圆盘与叉臂合在同一图层。按盘心和轮轴的偏置恢复拖距。"""
    pairs = [
        (i, [j for j, z in enumerate(pivots) if x == z and abs(tires[j].center[2] - t.center[2]) < 0.04 * t.radius])
        for i, (t, x) in enumerate(zip(tires, pivots))
        if x is not None
        and not t.trail
        and not t.carrier
        and t.kingpin is None
        and t.label.lower().startswith("caster")
    ]
    if not pairs:
        return set()
    labels = {tires[i].label for i, _ in pairs}
    parts = [p for p in body if p.label in labels]
    if not parts or sum(len(p.xyz) for p in parts) > 16000:
        return set()
    pieces = [q for p in parts for q in _islands(p, length)]
    if len(pieces) > 128:
        return set()
    done, used = set(), set()
    for i, pair in pairs:
        if len(pair) != 2 or i != pair[0]:
            continue
        t, u = [tires[j] for j in pair]
        if (
            t.label != u.label
            or u.trail
            or u.carrier
            or u.kingpin is not None
            or not t.rollers
            or not u.rollers
            or abs(t.radius - u.radius) > 0.02 * t.radius
        ):
            continue
        r = t.radius
        base = np.mean([t.center, u.center], axis=0)
        gap = abs(t.center[0] - u.center[0]) - 0.5 * (t.thickness + u.thickness)
        if not 0.35 * r < gap < 1.05 * r:
            continue
        seats, arms = [], []
        for p in pieces:
            if p.label != t.label or id(p) in used:
                continue
            c, d = _bounds(p)
            x, y, z = (c - base) / r
            if abs(x) > 0.04 or abs(z) > 1.12:
                continue
            w, h, depth = d / r
            if (
                0.33 < abs(z) < 1.02
                and 0.04 < y < 0.65
                and 0.58 < w < 1.38
                and abs(depth - w) < 0.03
                and 0.065 < h < 0.33
                and len(p.xyz) >= 24
            ):
                ring = np.linalg.norm(p.xyz[:, ::2] - c[::2], axis=1) / d[0]
                if ring.max() < 0.55 and np.count_nonzero(ring > 0.44) >= 12:
                    seats.append((p, c))
            if (
                0.3 < y < 0.98
                and y + 0.5 * h > 0.94
                and 0.02 < y - 0.5 * h < 0.32
                and 0.52 < h < 1.28
                and 0.43 * gap < d[0] < gap + 0.01 * r
                and 1.0 < depth < 2.15
                and abs(z) < 0.57
            ):
                arms.append(p)
        if len(seats) != 1 or len(arms) != 1:
            continue
        plate, center = seats[0]
        arm = arms[0]
        lo, hi = arm.extent()
        if not (
            lo[2] < min(base[2], center[2]) < max(base[2], center[2]) < hi[2]
            and lo[1] < plate.xyz[:, 1].max()
            and abs(center[0] - base[0]) < 0.018 * r
        ):
            continue
        # 仅在原转盘侵入两侧胶轮且叉臂足够高时，把转盘落在叉臂上端。保留原直径、厚度和主销位置。
        reach = max(abs(plate.xyz[:, 0] - base[0]))
        if reach > gap / 2:
            crown = max(p.xyz[:, 1].max() for wheel in (t, u) for p in wheel.rollers)
            if hi[1] < crown + 0.024 * r or hi[1] > crown + 0.32 * r:
                continue
            plate.xyz[:, 1] += hi[1] - 0.012 * r - plate.xyz[:, 1].min()
        signed = center[2] - base[2]
        pivot = base.copy()
        pivot[2] = center[2]
        t.carrier.extend((plate, arm))
        used.update([id(arm), id(plate)])
        for wheel in (t, u):
            if signed < 0:
                _align(wheel.rollers + wheel.carrier, pivot, np.diag([-1.0, 1.0, -1.0]))
                wheel.center[0] = 2 * base[0] - wheel.center[0]
                wheel.initial = float(np.pi)
            wheel.trail = float(abs(signed))
            wheel.center[2] = pivot[2] - abs(signed)
        done.add(i)
    if done:
        body[:] = [p for p in body if p.label not in labels] + [p for p in pieces if id(p) not in used]
    return done
