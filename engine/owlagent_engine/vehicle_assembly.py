"""把部件层次、每轮运动和原车外观写入同一个可移植的 glTF 文件。"""

from __future__ import annotations

from collections import defaultdict
import math

import numpy as np

from . import drive_geometry as geometry, drive_motion as motion, vehicle_import as source
from .wheel_rig import _GLB, _array, _check

_VERSION = 2


class AssemblyError(ValueError):
    """可直接给用户说明的车型或运动限制。"""


def _parts(pieces, center):
    # 尽量合并相同材质的 primitive，降低整车拍摄的导入、BVH 和内存开销。
    groups = defaultdict(list)
    for p in pieces:
        groups[(p.material, tuple(sorted(p.arrays)))].append(p)
    for (material, keys), group in groups.items():
        arrays = {k: np.concatenate([q.arrays[k] for q in group]) for k in keys}
        arrays["POSITION"] -= np.asarray(center, dtype="f")
        starts = np.cumsum([0, *(len(q.xyz) for q in group[:-1])])
        faces = np.concatenate(
            [
                q.faces + int(start) if q.faces.dtype.itemsize >= 4 else q.faces.astype(np.int32) + int(start)
                for q, start in zip(group, starts)
            ]
        )
        yield arrays, faces, material


def _start(model, dim, mode, anchor, clearance, count, axis, **details):
    root = model.node(
        "Carrier",
        extras=dict(
            driveVersion=_VERSION,
            purpose="visualization",
            travelAxis="+Z",
            wheelCount=count,
            dimensions=list(map(float, dim)),
            autoMode=mode,
            anchor=float(anchor),
            clearance=float(clearance),
            sourceAxis=axis,
            **details,
        ),
    )
    model.node("Body", root)
    return root


def _pivot(model, name, x, z, radius, *, pivot=None, fixed=False, trail=0.0, initial=0.0):
    """立轴属于底盘，轮轴属于立轴。双联轮的两条轮胎共享转向中心、各自滚动。"""
    pivot = float(x if pivot is None else pivot)
    offset = float(x - pivot)
    yaw = model.node(
        "Steer_" + name,
        0,
        translation=[pivot, float(radius), float(z + trail)],
        extras={"fixed": bool(fixed), "initialYaw": float(initial)},
    )
    roll = model.node(
        "Wheel_" + name,
        yaw,
        translation=[offset, 0.0, -float(trail)],
        extras={"radius": float(radius), "localAxis": "X"},
    )
    return yaw, roll


def _pair_center(t, tires, mode):
    if t.kingpin is not None:
        return t.kingpin
    # 平行双联脚轮和差速舵轮。不能把一对左右承载轮错误合成一副舵轮。
    if not (source._CASTER.search(t.label) or "drive_unit" in t.label.lower()):
        return None
    near = [
        q
        for q in tires
        if t.label == q.label
        and abs(q.center[0] - t.center[0]) < 2.7 * t.radius
        and abs(q.center[2] - t.center[2]) < 0.04 * t.radius
        and abs(q.radius - t.radius) < 0.04 * t.radius
    ]
    if len(near) == 2 and (mode == "opposed" or t.trail > 0 or near[0].center[0] * near[1].center[0] > 0):
        return float(np.mean([q.center[0] for q in near]))
    return None


def industrial(blob, count, settings, seconds):
    data, payload = source.unpack(blob)
    info, body, tires = source.identify(data, payload, settings.get("forward_axis", "auto"))
    if count is not None and count != len(tires):
        raise AssemblyError(f"识别到 {len(tires)} 个轮位。不能按指定轮数改装分件模型，请省略轮数或提供匹配的原件。")
    model = _GLB(data, payload)
    materials = model.doc.setdefault("materials", [])
    from . import wheel_wells

    dim = info["size"]
    details = {"centeredDrive": True} if info.get("centeredDrive") else {}
    if info["mode"] == "differential":
        from . import drive_seats
        from .wheel_islands import reclaim_hubs

        reclaim_hubs(body, tires, dim[2])
        seats = sum(drive_seats.fit(body, tire, materials) for tire in tires)
        if seats:
            details["innerSeats"] = seats
    crowns, lids = geometry.dress_rollers(tires, materials, details=details)
    shared = {p.material for p in body}
    separated = False
    for t in tires:
        if geometry.dress_drive(t, materials, shared):
            separated = True
    drive_inset = wheel_wells.seat_drive(body, tires, dim, info["anchor"]) if info["mode"] == "rear" else 0.0
    pivots = [_pair_center(t, tires, info["mode"]) for t in tires]
    for flag in ("steeringPose", "mixedAxle"):
        if info.get(flag):
            details[flag] = True
    wells, support = wheel_wells.fit(body, tires, pivots, dim, info["anchor"], details=details)
    well_count = len(support)
    if info.get("profileCasters") or info.get("singleCasters"):
        from .caster_profiles import collar

        details["singleCasters" if info.get("singleCasters") else "profileCasters"] = True
        for tire, pivot in zip(tires, pivots):
            if tire.roller_material is not None and tire.trail and pivot is not None and tire.center[0] >= pivot:
                collar(wells, tire, pivot)
    if info.get("mixedAxle"):
        from .wheel_variants import bearing

        for index, tire in enumerate(tires):
            spacer = bearing(tire, body)
            if spacer is not None:
                support[index] = spacer
                details["linkSeat"] = True
    cover = (well_count > 0 or info["mode"] == "opposed") and wheel_wells.service_cover(wells, body, tires, dim)
    clearance = min(q.xyz[:, 1].min() for q in body)
    if cover:
        clearance -= 0.0065 * min(dim[0], dim[2])
    _start(
        model,
        dim,
        info["mode"],
        info["anchor"],
        clearance,
        len(tires),
        info["axis"],
        sourceWheels=len(tires),
        forkliftRaised=info["raised"],
        housingLift=info.get("housingLift", 0.0),
        assembly="parts",
        wheelWells=well_count,
        smoothTreads=crowns,
        hubCovers=lids,
        serviceCover=cover,
        restoredRollers=sum(t.roller_material is not None and not t.trail for t in tires),
        **details,
    )
    if drive_inset:
        model.doc["nodes"][0]["extras"]["driveInset"] = drive_inset
    if separated:
        model.doc["nodes"][0]["extras"]["driveFinish"] = True
    if info.get("rollersLowered"):
        model.doc["nodes"][0]["extras"]["rollersLowered"] = True
    if info.get("sweepShells"):
        model.doc["nodes"][0]["extras"]["sweepShells"] = info["sweepShells"]

    def housing():
        yield from _parts(body, (0, 0, 0))
        yield from wells.parts(materials)

    model.node("Original housing", 1, mesh=model.mesh("Housing", housing()))
    for i, t in enumerate(tires, 1):
        name = f"{i:02}"
        x, _, z = t.center
        pivot = pivots[i - 1]
        fixed = wheel_wells.fixed_axle(t)
        yaw, roll = _pivot(model, name, x, z, t.radius, pivot=pivot, fixed=fixed, trail=t.trail, initial=t.initial)
        if t.roller_material is not None:
            items = geometry.roller(
                t.radius, t.thickness, t.roller_material, materials,
                crowned=bool(t.trail), single=bool(t.trail and info.get("singleCasters")),
            )
        else:
            items = _parts(t.rollers, t.center)
        model.node("Rotor_" + name, roll, mesh=model.mesh("Wheel and rim " + name, items))
        mount = support.get(i - 1)
        if t.roller_material is not None and t.trail and pivot is not None and x >= pivot:
            from .caster_profiles import bracket

            mount = bracket(t, pivot)
        if mount is not None or t.carrier:
            base = t.center.copy()
            base[2] += t.trail
            if pivot is not None:
                base[0] = pivot
            parts = list(_parts(t.carrier, base))
            if mount is not None:
                parts.extend(mount.parts(materials))
            model.node("Support_" + name, yaw, mesh=model.mesh("Fork " + name, parts))
    return animate(model, settings, seconds)


def carrier(model, hull, indices, material, size, edge, axles, found, settings, seconds):
    """单体低矮搬运车的可转向底盘。四轮默认前轮转向，三轴车默认前后桥反向转向。"""
    w, h, length, track, axle, r, tread = map(float, size)
    core = track - 0.5 * tread - 0.72 * r
    if core < 0.3 * r or axle < (2.28 if len(axles) == 3 else 1.22) * r:
        raise AssemblyError("车身下方没有足够的转向空间。请换用轮组已分开的模型。")
    _start(
        model,
        (w, h, length),
        "front" if len(axles) == 2 else "opposed",
        -axle if len(axles) == 2 else 0.0,
        0.45 * r,
        2 * len(axles),
        "+Z",
        sourceWheels=found,
        assembly="rebuild",
        jointOffset=0.5 * tread + 0.205 * r,
    )
    materials = model.doc.setdefault("materials", [])
    model.node("Original housing", 1, mesh=model.mesh("Housing", [(hull, indices, material)]))
    frame = geometry.chassis(size, edge, 2.23 * r, axles)
    model.node("Chassis", 1, mesh=model.mesh("Lower frame", frame.parts(materials)))
    wheel = model.mesh("Tread and hub", geometry.wheel(r, tread).parts(materials))
    spindle = model.mesh("Steering knuckle", geometry.spindle(r, tread).parts(materials))
    spring = model.mesh("Coilover", geometry.strut(r).parts(materials))
    shaft = model.mesh("CV joint and bellows", geometry.half_shaft(r).parts(materials))
    for end in reversed(axles):
        for sign in (1, -1):
            name = {1: "F", 0: "M", -1: "R"}[end] + ("L" if sign > 0 else "R")
            yaw, roll = _pivot(model, name, sign * track, end * axle, r)
            rot = [0, 1, 0, 0] if sign == -1 else [0, 0, 0, 1]
            model.node("Rotor_" + name, roll, mesh=wheel, rotation=rot)
            model.node("Support_" + name, yaw, mesh=spindle, rotation=rot)
            mount = [sign * (core + 0.253 * r), r, end * axle]
            model.node("Strut_" + name, 0, translation=mount, mesh=spring)
            model.node("Shaft_" + name, 0, translation=mount, mesh=shaft)
    return animate(model, settings, seconds)


def upgrade(data, payload, settings, seconds):
    """同一份旧直行动画可改拍转弯。沿用车壳和原 UV，不再对已经切过的车身做裁切。"""
    root = data["nodes"][0]["extras"]
    n = root["wheelCount"]
    p = data["meshes"][0]["primitives"][0]
    arrays = {k: _array(data, payload, a) for k, a in p["attributes"].items()}
    v = arrays["POSITION"]
    idx = _array(data, payload, p["indices"]).reshape((-1, 3))
    x, r, z = map(abs, data["nodes"][3]["translation"])
    h = float(v[:, 1].max())
    edge = v[np.abs(v[:, 1] - 2.23 * r) < 1e-5]
    _check(len(edge) >= 12 and np.isfinite(edge).all())
    animation = data["animations"][0]
    sampler = next(c["sampler"] for c in animation["channels"] if c["target"]["path"] == "translation")
    travel = _array(data, payload, animation["samplers"][sampler]["output"])
    length = float(travel[-1, 2]) / 1.2
    tread = (
        -float(_array(data, payload, data["meshes"][2]["primitives"][0]["attributes"]["POSITION"])[:, 0].min()) * 2
    )
    size = (max(float(np.ptp(v[:, 0])), 2 * x + tread), h, length, x, z, r, tread)
    _check(
        0.04 < length < 21
        and 0.01 * length < r < 0.2 * length
        and 0.25 * r < tread < 1.25 * r
        and 0.13 * length < z < 0.49 * length
    )
    return carrier(
        _GLB(data, payload),
        arrays,
        idx,
        p.get("material"),
        size,
        edge,
        (-1, 1) if n == 4 else (-1, 0, 1),
        root.get("sourceWheels", n),
        settings,
        seconds,
    )


def mounts(nodes):
    """从轴心读取每个车轮的位置。也用于重复拍摄时复算动作。"""
    for i, n in enumerate(nodes):
        if not n["name"].startswith("Steer_"):
            continue
        pivot, r, z = n["translation"]
        j = n["children"][0]
        wheel = nodes[j]
        offset = wheel["translation"][0]
        yield (
            i,
            j,
            dict(
                x=pivot + offset,
                pivot_x=pivot,
                radius=r,
                z=z,
                fixed=n["extras"]["fixed"],
                trail=-wheel["translation"][2],
                initial=n["extras"].get("initialYaw", 0.0),
            ),
        )


def _motion(doc, settings, seconds):
    nodes = doc["nodes"]
    e = nodes[0]["extras"]
    if settings.get("forward_axis", "auto") not in ("auto", e["sourceAxis"]):
        raise AssemblyError("已装配的车轮无法更改车头方向。请使用装配前的原件。")
    specs = [s for _, _, s in mounts(nodes)]
    try:
        return motion.tracks(e["dimensions"], specs, settings, e["autoMode"], e["anchor"], e["clearance"], seconds)
    except ValueError as exc:
        raise AssemblyError(str(exc)) from exc


def _strut(base, pitch, roll):
    """下支点随轮架走。上座跟车身做俯仰和侧倾，伸缩筒在两支点间摆动。"""
    px, r, pz = base
    top = 1.90 * r
    cx, sx = np.cos(pitch), np.sin(pitch)
    cz, sz = np.cos(roll), np.sin(roll)
    height = top * cx - pz * sx
    dx = px * (cz - 1.0) - height * sz
    dy = px * sz + height * cz - r
    dz = top * sx + pz * (cx - 1.0)
    reach = np.sqrt(dx * dx + dy * dy + dz * dz)
    _check(np.all(dy > 0.0))
    # 从局部 +Y 到两支点连线的最短转动，没有沿筒身自转的自由度。
    quat = np.column_stack((dz, np.zeros_like(dx), -dx, reach + dy))
    return quat / np.linalg.norm(quat, axis=1, keepdims=True), reach / (0.90 * r)


def _channels(nodes, take):
    yield 0, "translation", take["root"]
    yield 0, "rotation", motion.quat(take["yaw"], 1)
    x, z = take["pitch"] * 0.5, take["roll"] * 0.5
    # qz · qx。车身相对独立轮架俯仰及侧倾，接地点不跟着车身上下漂浮。
    yield (
        1,
        "rotation",
        np.column_stack(
            (np.sin(x) * np.cos(z), np.sin(x) * np.sin(z), np.cos(x) * np.sin(z), np.cos(x) * np.cos(z))
        ),
    )
    for (i, j, _), (yaw, phase) in zip(mounts(nodes), take["wheels"], strict=True):
        yield i, "rotation", motion.quat(yaw, 1)
        yield j, "rotation", motion.quat(phase, 0)
        # 主销外侧的转向节与下摆臂的固定支点始终相接。不能将整根半轴作为转向节的刚性子件。
        if "jointOffset" in nodes[0]["extras"]:
            joint = nodes[i + 5]
            sign = 1 if joint["translation"][0] > 0 else -1
            stub = nodes[0]["extras"]["jointOffset"]
            x0 = nodes[i]["translation"][0] - joint["translation"][0]
            dx = x0 - sign * stub * np.cos(yaw)
            dz = sign * stub * np.sin(yaw)
            extension = np.hypot(dx, dz) / joint["translation"][1]
            _check(0.15 <= extension.min() and extension.max() <= 1.0)
            yield i + 5, "rotation", motion.quat(np.unwrap(np.arctan2(-dz, dx)), 1)
            yield i + 5, "scale", np.column_stack((extension, np.ones((len(yaw), 2))))
    for i, node in enumerate(nodes):
        if node["name"].startswith("Strut_"):
            rotation, scale = _strut(node["translation"], take["pitch"], take["roll"])
            if nodes[0]["extras"].get("articulatedStruts"):
                yield i, "rotation", rotation
            else:
                # 旧文件只按两座的高度差伸缩，读取校验仍按原来的投影计算。
                scale *= 1.0 - 2.0 * (rotation[:, 0] ** 2 + rotation[:, 2] ** 2)
            ones = np.ones(len(scale))
            yield i, "scale", np.column_stack((ones, scale, ones))


def animate(model, settings, seconds):
    doc = model.doc
    e = doc["nodes"][0]["extras"]
    # 旧版分件动画可能只标记了货叉。改拍时重新检查参考轴，保留旧动画的读取能力。
    if (
        e["assembly"] == "parts"
        and settings.get("drive_path", "straight") != "straight"
        and settings.get("steering", "auto") not in ("auto", e["autoMode"])
    ):
        fixed = any(
            not spec["trail"] and abs(spec["z"] - e["anchor"]) < 0.006 * e["dimensions"][2]
            for _, _, spec in mounts(doc["nodes"])
        )
        if fixed:
            mode = motion.MODES[e["autoMode"]]
            raise AssemblyError(
                f"这台车有固定轮轴，所选方式会让轮胎转入车架。请选择自动或{mode}，仍可左转、右转和走 S 弯。"
            )
    if e["assembly"] == "rebuild":
        e["articulatedStruts"] = True
    take = _motion(doc, settings, seconds)
    e.update(
        geometryBytes=len(model.bin),
        geometryViews=len(doc["bufferViews"]),
        geometryAccessors=len(doc["accessors"]),
        drivePath=take["path"],
        steering=take["mode"],
        ride=settings.get("suspension", "auto"),
        duration=float(seconds),
    )
    doc["extras"] = {"motion": settings}
    timeline = model.acc(take["t"], bounds=True)
    channels, samplers = [], []
    for target, kind, values in _channels(doc["nodes"], take):
        channels.append(dict(sampler=len(samplers), target=dict(node=target, path=kind)))
        samplers.append(dict(input=timeline, output=model.acc(values), interpolation="LINEAR"))
    doc["animations"] = [dict(name="Drive", channels=channels, samplers=samplers)]
    if len(model.bin) > 63 * 1024**2:
        raise AssemblyError("装配结果超过 64 MB。请先简化原件的网格或贴图，原件未改动。")
    blob = model.export()
    _check(len(blob) <= 64 * 1024**2)
    return blob


def retarget(data, payload, changes, seconds):
    """只替换运动数据，反复修改路线不累积旧动画。必须先通过校验。"""
    e = data["nodes"][0]["extras"]
    settings = motion.options({**data["extras"]["motion"], **changes})
    model = _GLB({}, b"")
    model.doc = data
    model.bin = bytearray(payload[: e["geometryBytes"]])
    del data["accessors"][e["geometryAccessors"] :]
    del data["bufferViews"][e["geometryViews"] :]
    return animate(model, settings, seconds)


def receipt(doc):
    e = doc["nodes"][0]["extras"]
    if not e.get("driveVersion"):
        return "直行"
    path = motion.PATHS[e["drivePath"]]
    if e["drivePath"] != "straight":
        path += "（" + motion.MODES[e["steering"]] + "）"
    return path


def changes(e):
    """模型下载、预览和成片使用同一份结构变动说明。"""
    notes = []
    if e.get("driveInset"):
        notes.append(
            f"原轮组与后罩重叠。为保留后罩，演示副本的后舵轮向车内移动了 {e['driveInset'] * 1000:.1f} 毫米。"
        )
    if e.get("steeringPose"):
        notes.append("原件包含重叠的两种舵轮姿态。动画保留带减速器的轮组，按主销位置回正。")
    if e.get("linkSeat"):
        notes.append("按减速器与上座的间隙补入了示意连接板和轴套。")
    if e.get("mixedAxle"):
        notes.append("已分离单侧驱动轮与对侧双联脚轮，同位重复轮件只显示一组。")
    if e.get("centeredDrive"):
        notes.append("已按原轮毂的螺栓位置对齐减速器与轮轴。")
    if e.get("innerSeats"):
        notes.append(f"按原轮内侧螺栓孔距和底板高度补入了 {e['innerSeats']} 个示意轴承座。")
    if e.get("twinSeats"):
        notes.append(f"已按原主销位置装配 {e['twinSeats']} 组双联脚轮与转盘。")
    if e.get("driveFinish"):
        notes.append("原舵轮与外壳共用车漆，已在动画副本中区分胎面、轮毂与支架材质。")
    if e.get("rollersLowered"):
        notes.append("已将承载轮沿原摆臂放至地面。")
    if e.get("assembly") == "rebuild":
        notes.append("行走机构为演示结构。")
    if e.get("profileCasters"):
        notes.append(
            "原件只保留局部胎面和四处脚轮轮廓。按轮径、轮距和上座位置补入了四组示意双联轮，胎宽与支架为推定值。"
        )
    if e.get("singleCasters"):
        notes.append("按四处残留胎面和上座位置补全了四个单脚轮，保留原始轮向与拖距。支架、轮毂与安装垫板为示意件。")
    if e.get("roundedCasters"):
        notes.append(f"按原轴位、轮径和胎宽为 {e['roundedCasters']} 个简化脚轮补出圆弧胎肩与示意轮毂。")
    if e.get("restoredRollers"):
        notes.append(f"按接地轮廓补齐了 {e['restoredRollers']} 个承载滚轮。")
    if e.get("wheelWells"):
        notes.append(f"已给 {e['wheelWells']} 组轮胎补出底板间隙。")
    elif e.get("wheelClearance"):
        notes.append("动画副本已按轮胎与轮架的转动范围局部修整底板间隙。")
    if e.get("sweepShells"):
        notes.append("动画副本已隐藏与双联脚轮重叠的回转包络，保留原轮架。")
    if e.get("forkliftRaised"):
        notes.append("货叉已留出行驶间隙。")
    if e.get("housingLift"):
        notes.append("已微调车架离地间隙。")
    if e.get("serviceCover"):
        notes.append("空白底板补有示意检修盖。")
    if e.get("hubCovers"):
        notes.append("空白轮心补有示意检修盖。")
    return "".join(notes)


def validate(doc, payload):
    """限制为固定层次的局部刚体。核对运动采样和几何边界后才可交给离线渲染器。"""
    nodes = doc["nodes"]
    e = nodes[0]["extras"]
    n = e["wheelCount"]
    _check(
        e["driveVersion"] == 2
        and type(n) is int
        and 2 <= n <= 16
        and 3 + 3 * n <= len(nodes) <= 4 + (6 if "jointOffset" in e else 5) * n
    )
    _check(nodes[0]["name"] == "Carrier" and nodes[1]["name"] == "Body" and nodes[2]["name"] == "Original housing")
    built = e["assembly"] == "rebuild"
    _check((built and n in (4, 6)) or e["assembly"] == "parts")
    if "articulatedStruts" in e:
        _check(built and e["articulatedStruts"] is True)
    if "jointOffset" in e:
        _check(built and 0 < e["jointOffset"] < e["dimensions"][2])
    _check(e["autoMode"] in motion.MODES and e["sourceAxis"] in motion.AXES[1:])
    w, h, length = e["dimensions"]
    _check(
        0.04 < length < 24
        and 0.15 * length < w < 1.81 * length
        and 0.04 * length < h < (4.5 if not built and n == 10 else 3) * length
        and abs(e["anchor"]) <= length
        and 0 < e["clearance"] < length
    )
    if "driveInset" in e:
        _check(
            not built
            and e["autoMode"] == "rear"
            and type(e["driveInset"]) in (int, float)
            and 0 < e["driveInset"] < 0.049 * length
        )
    if "profileCasters" in e:
        _check(not built and e["profileCasters"] is True and n == 10 and e["autoMode"] == "differential")
    if "singleCasters" in e:
        _check(not built and e["singleCasters"] is True and n == 6 and e["autoMode"] == "differential")
    if "roundedCasters" in e:
        _check(not built and type(e["roundedCasters"]) is int and 1 <= e["roundedCasters"] <= min(8, n))
    if "twinSeats" in e:
        _check(not built and type(e["twinSeats"]) is int and 1 <= e["twinSeats"] <= n // 2)
    for flag in ("centeredDrive", "wheelClearance", "steeringPose", "mixedAxle", "linkSeat"):
        if flag in e:
            _check(not built and e[flag] is True)
    _check(2 <= e["duration"] <= 12 and doc["extras"]["motion"] == motion.options(doc["extras"]["motion"]))
    used = set()
    parents = {}
    for i, node in enumerate(nodes):
        _check(set(node) <= {"name", "mesh", "children", "rotation", "translation", "extras"})
        _check(node.get("rotation", [0, 0, 0, 1]) in ([0, 0, 0, 1], [0, 1, 0, 0]))
        if "translation" in node:
            _check(len(node["translation"]) == 3 and all(abs(x) < 2 * length for x in node["translation"]))
        if "mesh" in node:
            _check(
                type(node["mesh"]) is int and 0 <= node["mesh"] < len(doc["meshes"]) and not node.get("children")
            )
            used.add(node["mesh"])
        for j in node.get("children", []):
            _check(type(j) is int and i < j < len(nodes) and j not in parents)
            parents[j] = i
    _check(len(used) == len(doc["meshes"]) and len(parents) == len(nodes) - 1)
    _check(nodes[1]["children"] == ([2, 3] if built else [2]) and nodes[2]["mesh"] == 0 and parents[1] == 0)
    seen = set(range(4 if built else 3))
    for i, j, s in mounts(nodes):
        name = nodes[i]["name"][6:]
        _check(
            parents[i] == 0
            and len(nodes[i]["children"]) in (1, 2)
            and nodes[j]["name"] == "Wheel_" + name
            and len(nodes[j]["children"]) == 1
        )
        k = nodes[j]["children"][0]
        _check(nodes[k]["name"] == "Rotor_" + name and "mesh" in nodes[k])
        _check(
            0.004 * length < s["radius"] < 0.25 * length
            and nodes[j]["extras"]["radius"] == s["radius"]
            and abs(s["x"]) < 0.62 * w
            and abs(s["z"]) < 0.6 * length
            and type(s["fixed"]) is bool
        )
        _check(nodes[j]["translation"][1] == 0 and abs(s["initial"]) <= math.pi)
        _check(
            (s["trail"] == 0 and s["initial"] == 0)
            or (0.17 * s["radius"] <= s["trail"] <= 1.55 * s["radius"] and not s["fixed"])
        )
        seen.update((i, j, k))
        if len(nodes[i]["children"]) > 1:
            other = nodes[i]["children"][1]
            _check(nodes[other]["name"] == "Support_" + name and "mesh" in nodes[other])
            seen.add(other)
        if built:
            _check(
                nodes[i + 4]["name"] == "Strut_" + name
                and parents[i + 4] == 0
                and "mesh" in nodes[i + 4]
                and nodes[i + 4]["translation"][1] == s["radius"]
            )
            seen.add(i + 4)
            if "jointOffset" in e:
                _check(
                    nodes[i + 5]["name"] == "Shaft_" + name
                    and parents[i + 5] == 0
                    and "mesh" in nodes[i + 5]
                    and nodes[i + 5]["translation"] == nodes[i + 4]["translation"]
                )
                seen.add(i + 5)
    _check(len(seen) == len(nodes) and len(list(mounts(nodes))) == n)
    take = _motion(doc, doc["extras"]["motion"], e["duration"])
    _check(e["steering"] == take["mode"] and e["drivePath"] == take["path"])
    animation = doc["animations"][0]
    time = e["geometryAccessors"]
    views = e["geometryViews"]
    _check(
        type(time) is int
        and 0 < time < len(doc["accessors"])
        and type(views) is int
        and 0 < views < len(doc["bufferViews"])
    )
    _check(e["geometryBytes"] == doc["bufferViews"][views]["byteOffset"] and type(e["geometryBytes"]) is int)
    _check(all(0 <= a["bufferView"] < views for a in doc["accessors"][:time]))
    _check(all(0 <= p["bufferView"] < views for p in doc.get("images", [])))
    _check(all(v["byteOffset"] + v["byteLength"] <= e["geometryBytes"] for v in doc["bufferViews"][:views]))
    clock = _array(doc, payload, time)
    _check(clock.shape == (len(take["t"]), 1) and np.allclose(clock[:, 0], take["t"], atol=2e-6))
    expected = list(_channels(nodes, take))
    _check(len(animation["channels"]) == len(animation["samplers"]) == len(expected))
    _check(
        len(doc["accessors"]) == time + 1 + len(expected) and len(doc["bufferViews"]) == views + 1 + len(expected)
    )
    for k, (idx, path, values) in enumerate(expected):
        _check(animation["channels"][k] == dict(sampler=k, target=dict(node=idx, path=path)))
        _check(animation["samplers"][k] == dict(input=time, output=time + 1 + k, interpolation="LINEAR"))
        data = _array(doc, payload, time + 1 + k)
        _check(data.dtype.kind == "f" and data.shape == values.shape and np.allclose(data, values, atol=2e-6))
    return time
