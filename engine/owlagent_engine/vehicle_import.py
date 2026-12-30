"""按部件读取工业 GLB。只读取内嵌三角网格，压缩部件复用本地三维组件的解码器。"""

from __future__ import annotations

from dataclasses import dataclass
import os
import re

import numpy as np

from .wheel_rig import _check, _transform, _unpack

_COMPRESSION = "EXT_meshopt_compression"
_ALLOWED = {
    _COMPRESSION,
    "KHR_mesh_quantization",
    "KHR_materials_clearcoat",
    "KHR_materials_specular",
    "KHR_materials_ior",
    "KHR_materials_emissive_strength",
    "KHR_texture_transform",
    "KHR_materials_unlit",
}


def _decoder():
    import ctypes as ct

    from . import animation3d, toolpaths

    library = animation3d.mesh_library()
    if not library:
        hint = toolpaths.install_hint("animation", "压缩模型需要一键配置包中的三维动画组件。")
        raise ValueError((hint if os.name == "nt" else "压缩模型要用三维渲染程序自带的解码库。" + hint) + "原件未改动。")
    # 路径由本地安装位置决定，不从 GLB 中读取 DLL 或脚本。
    lib = ct.CDLL(str(library.resolve()))
    vtx = lib.meshopt_decodeVertexBuffer
    idx = lib.meshopt_decodeIndexBuffer
    octa = lib.meshopt_decodeFilterOct
    for decode in (vtx, idx):
        decode.restype = ct.c_int
        decode.argtypes = (ct.c_void_p, ct.c_size_t, ct.c_size_t, ct.c_char_p, ct.c_size_t)
    octa.restype = None
    octa.argtypes = (ct.c_void_p, ct.c_size_t, ct.c_size_t)

    def decompress(ext, src, dst):
        mode = ext["mode"]
        count, stride = ext["count"], ext["byteStride"]
        fmt = ext.get("filter", "NONE")
        _check(
            type(count) is int
            and type(stride) is int
            and 0 < count <= 3600000
            and len(dst) == stride * count
            and len(src) > 0
        )
        if mode == "TRIANGLES":
            _check(stride in (2, 4) and count % 3 == 0 and fmt == "NONE")
            op = idx
        else:
            _check(
                mode == "ATTRIBUTES"
                and 4 <= stride <= 256
                and stride % 4 == 0
                and (fmt == "NONE" or (fmt == "OCTAHEDRAL" and stride in (4, 8)))
            )
            op = vtx
        target = (ct.c_ubyte * len(dst)).from_buffer(dst)
        _check(op(target, count, stride, bytes(src), len(src)) == 0)
        if fmt == "OCTAHEDRAL":
            octa(target, count, stride)

    return decompress


def _piece(payload, view):
    start = view.get("byteOffset", 0)
    length = view["byteLength"]
    _check(
        type(start) is int
        and type(length) is int
        and view["buffer"] == 0
        and 0 <= start < start + length <= len(payload)
    )
    return payload[start : start + length]


def unpack(blob):
    doc, payload = _unpack(blob, allow_meshopt=True)
    _check(
        not doc.get("animations")
        and not doc.get("skins")
        and not doc.get("extensions")
        and not set(doc.get("extensionsRequired", []) + doc.get("extensionsUsed", [])) - _ALLOWED
        and 0 < len(doc["nodes"]) <= 1600
        and len(doc["meshes"]) <= 1600
        and len(doc["accessors"]) <= 6000
        and len(doc.get("materials", [])) <= 96
        and len(doc["bufferViews"]) <= 6000
        and len(payload) <= 64 * 1024**2
    )
    decode = None
    raw = bytearray()
    for view in doc["bufferViews"]:
        length = view["byteLength"]
        start = len(raw)
        _check(type(length) is int and length > 0 and start + length <= 96 * 1024**2)
        compressed = view.get("extensions", {}).get(_COMPRESSION)
        if compressed:
            if decode is None:
                decode = _decoder()
            raw.extend(bytes(length))
            decode(compressed, _piece(payload, compressed), memoryview(raw)[start:])
        else:
            raw.extend(_piece(payload, view))
        view.pop("extensions", None)
        view.update(buffer=0, byteOffset=start)
        raw.extend(bytes(-len(raw) % 4))
    doc["buffers"] = [{"byteLength": len(raw)}]
    for key in ("extensionsUsed", "extensionsRequired"):
        if key in doc:
            doc[key] = [e for e in doc[key] if e not in (_COMPRESSION, "KHR_mesh_quantization")]
            if not doc[key]:
                del doc[key]
    return doc, memoryview(raw)


def _at(items, n):
    _check(type(n) is int and 0 <= n < len(items))
    return items[n]


def attribute(doc, data, idx, kind):
    attr = _at(doc["accessors"], idx)
    view = _at(doc["bufferViews"], attr["bufferView"])
    n, component = attr["count"], attr["componentType"]
    cols = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[kind]
    dtype = np.dtype({5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[component])
    row = cols * dtype.itemsize
    offset, stride = attr.get("byteOffset", 0), view.get("byteStride", row)
    _check(
        "sparse" not in attr
        and attr["type"] == kind
        and type(n) is int
        and 0 < n <= 3600000
        and type(offset) is int
        and offset >= 0
        and type(stride) is int
        and row <= stride <= 256
        and offset + (n - 1) * stride + row <= view["byteLength"]
    )
    a = np.ndarray(
        (n, cols), dtype=dtype, buffer=data, offset=view["byteOffset"] + offset, strides=(stride, dtype.itemsize)
    )
    if kind == "SCALAR":
        _check(dtype.kind == "u" and not attr.get("normalized"))
        return a
    if dtype.kind == "f":
        _check(np.isfinite(a).all() and not attr.get("normalized"))
        return a
    _check(dtype.itemsize in (1, 2))
    if attr.get("normalized"):
        return np.maximum(-1, a.astype("f") / float(np.iinfo(dtype).max))
    return a.astype("f")


@dataclass
class Part:
    label: str
    arrays: dict
    faces: np.ndarray
    material: int | None
    mat_name: str

    @property
    def xyz(self):
        return self.arrays["POSITION"]

    def extent(self):
        return self.xyz.min(0), self.xyz.max(0)


def parts(doc, payload):
    """烘入刚体节点的局部变换，保留每块的纹理坐标和材质引用。嵌套树不接受环或共享节点。"""
    seen = set()
    count = triangles = 0
    root = _at(doc["scenes"], doc.get("scene", 0))
    stack = [(n, np.eye(4), "") for n in root["nodes"]]
    while stack:
        id_, parent, prefix = stack.pop()
        obj = _at(doc["nodes"], id_)
        _check(id_ not in seen and "skin" not in obj and not obj.get("extensions"))
        seen.add(id_)
        world = parent @ _transform(obj)
        basis = world[:3, :3]
        _check(
            np.isfinite(world).all()
            and np.all(np.abs(world) < 100000)
            and np.allclose(world[3], (0, 0, 0, 1))
            and abs(np.linalg.det(basis)) > 1e-18
        )
        label = str(obj.get("name") or prefix)[:112]
        children = obj.get("children", [])
        _check(len(stack) + len(children) <= len(doc["nodes"]))
        stack.extend((n, world, label) for n in children)
        if "mesh" not in obj:
            continue
        mesh = _at(doc["meshes"], obj["mesh"])
        for p in mesh["primitives"]:
            _check(not p.get("extensions") and not p.get("targets") and p.get("mode", 4) == 4)
            attrs = p["attributes"]
            _check(set(attrs) <= {"POSITION", "NORMAL", "TEXCOORD_0", "TANGENT"})
            q = attribute(doc, payload, attrs["POSITION"], "VEC3")
            count += len(q)
            _check(count <= 1600000)
            f = (
                attribute(doc, payload, p["indices"], "SCALAR")
                if "indices" in p
                else np.arange(len(q), dtype=np.uint32)
            ).reshape((-1, 3))
            triangles += len(f)
            _check(triangles <= 2100000 and f.max() < len(q))
            a = {"POSITION": q @ basis.T.astype("f") + world[:3, 3].astype("f")}
            if "NORMAL" in attrs:
                normal = attribute(doc, payload, attrs["NORMAL"], "VEC3")
                _check(len(normal) == len(q))
                normal = normal @ np.linalg.inv(basis).astype("f")
                a["NORMAL"] = normal / np.linalg.norm(normal, axis=1, keepdims=True).clip(1e-8)
            if "TEXCOORD_0" in attrs:
                uv = attribute(doc, payload, attrs["TEXCOORD_0"], "VEC2")
                _check(len(uv) == len(q))
                a["TEXCOORD_0"] = uv
            material = p.get("material")
            label_mat = str(_at(doc["materials"], material).get("name", "")) if material is not None else ""
            yield Part(
                label or str(mesh.get("name", "")),
                a,
                f[:, ::-1] if np.linalg.det(basis) < 0 else f,
                material,
                label_mat,
            )


@dataclass
class Tire:
    center: np.ndarray
    radius: float
    thickness: float
    label: str
    rollers: list[Part]
    carrier: list[Part]
    roller_material: int | None = None
    trail: float = 0.0
    initial: float = 0.0
    kingpin: float | None = None


_RUBBER = re.compile(
    r"驱动轮|承载轮|平衡轮|前轮|后轮|轮胎|左轮|右轮|"
    r"(?:^|[._ -])(?:wheel|tyre|tire|drive|caster)s?(?:$|[._ -])",
    re.I,
)
_STATIC = re.compile(r"护罩|挡板|轮眉|轮拱|支腿|guard|arch|fender|bracket", re.I)
_HUB = re.compile(r"轮毂|轮辋|hub|rim", re.I)
_CASTER = re.compile(r"caster|平衡轮", re.I)


def _split(part):
    """只在面与面之间有明确空隙时分开并排轮。绝不切过三角面。"""
    groups = [part]
    for axis in (0, 2):
        pieces = []
        for chunk in groups:
            lo, hi = chunk.extent()
            span = hi[1] - lo[1]
            if span < 1e-7 or hi[axis] - lo[axis] < 1.1 * span:
                pieces.append(chunk)
                continue
            limits = chunk.xyz[chunk.faces, axis]
            order = np.argsort(limits.min(1))
            lower = limits.min(1)[order]
            upper = np.maximum.accumulate(limits.max(1)[order])
            breaks = 1 + np.flatnonzero(lower[1:] - upper[:-1] > 0.16 * span)
            if not len(breaks):
                pieces.append(chunk)
                continue
            _check(len(breaks) < 24)
            for select in np.split(order, breaks):
                ids, index = np.unique(chunk.faces[select].ravel(), return_inverse=True)
                pieces.append(
                    Part(
                        chunk.label,
                        {k: v[ids] for k, v in chunk.arrays.items()},
                        index.reshape((-1, 3)),
                        chunk.material,
                        chunk.mat_name,
                    )
                )
        groups = pieces
    return groups


def _matches(part):
    return not _STATIC.search(part.label) and (
        _RUBBER.search(part.label) or re.search("脚轮|承载轮|驱动轮|轮胎", part.mat_name)
    )


def _tire(part, length, *, suspended=False):
    lo, hi = part.extent()
    d = hi - lo
    # 宽型承载滚轮的轴向宽度可超过直径，须额外确认圆周和左右对称分布。
    wide = d[0] >= 0.92 * d[1]
    if wide and (
        not re.search("橙色|滚轮|脚轮|承载轮", part.mat_name) or d[1] > 0.065 * length or len(part.xyz) < 70
    ):
        return None
    if (
        len(part.xyz) < 20
        or (not suspended and lo[1] > min(0.008 * length, 0.021 * d[1]))
        or not 0.012 * length < d[1] < 0.48 * length
        or not 0.91 * d[1] <= d[2] <= 1.09 * d[1]
        or not 0.07 * d[1] < d[0] < 1.58 * d[1]
    ):
        return None
    mid = 0.5 * (lo + hi)
    # 外圆对轴线应有足够的角覆盖率。排除方形支座以及把整个转向总成当成轮胎的情况。
    yz = part.xyz[:, 1:] - mid[1:]
    radial = np.linalg.norm(yz, axis=1)
    r = float(radial.max())
    outer = yz[radial > 0.95 * r]
    if r > 0.55 * d[1] or len(outer) < 12:
        return None
    angles = np.sort(np.arctan2(outer[:, 0], outer[:, 1]))
    if np.diff(angles, append=angles[0] + 2 * np.pi).max() > (0.29 if wide else 0.74):
        return None
    return Tire(mid, r, float(d[0]), part.label, [part], [])


def _fork_rollers(part, length):
    """装配四处被叉板截断的承载滚轮。用各自的残余圆弧拟合，再检查左右、前后轮距与接地。"""
    from .wheel_islands import _islands

    if not re.search("脚轮|滚轮|承载轮", part.mat_name) or part.material is None:
        return None
    lo, hi = part.extent()
    h = float(hi[1] - lo[1])
    if not (0.015 * length < h < 0.11 * length and lo[0] < -h and hi[0] > h and lo[1] < 0.003 * length):
        return None
    return _fit_rollers(_islands(part, length), length, h, part.material)


def _fit_rollers(pieces, length, h, material):
    tires = []
    for piece in pieces:
        low, high = piece.extent()
        if low[1] > 0.003 * length:
            continue
        if len(piece.xyz) < 60 or len(tires) >= 4:
            return None
        width = float(high[0] - low[0])
        yz = piece.xyz[:, 1:].astype(float)
        pivot = (high[1:] + low[1:]) * 0.5
        uv = (yz - pivot) / h
        # 圆心未必在包围盒中心。用整个可见弧估计，不能只从最底部几顶点外推。
        coeff = np.column_stack((2 * uv, np.ones(len(uv))))
        sol, _, rank, _ = np.linalg.lstsq(coeff, np.sum(uv * uv, axis=1), rcond=None)
        axis = pivot + sol[:2] * h
        d = np.linalg.norm(yz - axis, axis=1)
        r = float(np.median(d))
        arc = np.sort(np.arctan2(*(yz - axis).T))
        if (
            rank < 3
            or not 0.35 * h < r < 0.68 * h
            or not 0.72 * r < width < 2.45 * r
            or not 0.8 * r < axis[0] < 1.25 * r
            or np.diff(arc, append=arc[0] + np.pi * 2).max() > 3.35
            or min(d) < 0.55 * r
            or max(d) > 1.32 * r
            or np.median(abs(d - r)) > 0.12 * r
        ):
            return None
        center = np.array([0.5 * (low[0] + high[0]), r, axis[1]])
        tires.append(Tire(center, r, width, "承载轮", [], [], material))
    if len(tires) != 4:
        return None
    tires.sort(key=lambda q: (q.center[0] > 0, q.center[2]))
    r = float(np.median([t.radius for t in tires]))
    if (
        any(abs(t.radius - r) > 0.12 * r or abs(t.thickness - tires[0].thickness) > 0.1 * r for t in tires)
        or not tires[1].center[0] < -r < r < tires[2].center[0]
    ):
        return None
    for i in (0, 1):
        if (
            abs(tires[i].center[2] - tires[i + 2].center[2]) > 0.15 * r
            or abs(tires[2 * i].center[0] - tires[2 * i + 1].center[0]) > 0.1 * r
            or not 2.05 * r < tires[2 * i + 1].center[2] - tires[2 * i].center[2] < 5 * r
        ):
            return None
    for t in tires:
        t.center[1] = t.radius = r
    return tires


def _attach(part, tires):
    """轮毂随胎滚动。转向支架只绕立轴偏转，固定式护罩始终留在车身。"""
    lo, hi = part.extent()
    c = (lo + hi) / 2
    best = None
    frame = re.search(r"车架|支架|机架|撑板|bracket|housing|frame", part.mat_name, re.I)
    for tire in () if frame else tires:
        same = part.label == tire.label
        if not (same or _HUB.search(part.label) or _HUB.search(part.mat_name)):
            continue
        r = tire.radius
        delta = (c - tire.center) / r
        where = np.linalg.norm(delta)
        if abs(c[0] - tire.center[0]) > 0.6 * tire.thickness + 0.47 * r or np.linalg.norm(delta[1:]) > 0.25:
            continue
        radial = np.linalg.norm(part.xyz[:, 1:] - tire.center[1:], axis=1)
        if radial.max() > 1.015 * r or hi[0] - lo[0] > max(2 * tire.thickness, 1.35 * r):
            continue
        # 宽型承载滚轮的销轴端盖位于叉臂外侧，中间有明显间隔，应固定在叉臂上。
        if (
            tire.thickness > 1.84 * r
            and (
                lo[0] > tire.center[0] + 0.5 * tire.thickness + 0.15 * r
                or hi[0] < tire.center[0] - 0.5 * tire.thickness - 0.15 * r
            )
            and radial.max() < 0.48 * r
            and hi[0] - lo[0] < 0.24 * r
        ):
            continue
        if best is None or where < best[0]:
            best = (where, tire)
    if best:
        best[1].rollers.append(part)
        return True
    candidates = [t for t in tires if t.label == part.label]
    if len(candidates) == 1 and any(word in part.label for word in ("驱动轮总成", "平衡轮", "转向轮")):
        candidates[0].carrier.append(part)
        return True
    return False


def _orientation(pieces, extent, axis):
    if axis != "auto":
        return axis
    votes = []
    for p in pieces:
        if not _matches(p):
            continue
        lo, hi = p.extent()
        d = hi - lo
        if lo[1] > 0.011 * extent.max() or d[1] < 0.01 * extent.max():
            continue
        if 0.9 * d[1] < d[0] < 1.1 * d[1] and d[2] < 0.9 * d[1]:
            votes.append(0)
        elif 0.9 * d[1] < d[2] < 1.1 * d[1] and d[0] < 0.9 * d[1]:
            votes.append(2)
    paired = any("货叉" in p.label + p.mat_name for p in pieces) and any("脚轮" in p.mat_name for p in pieces)
    _check(len(votes) >= 2 or (votes and paired))
    direction = 0 if votes.count(0) > votes.count(2) else 2
    # 货叉一侧为正向。牵引车使用牵引钩相反的一端。未标明正反时采用正坐标。
    for key, sign in ((r"牵引钩|tow[ _-]?hitch", -1), (r"货叉|fork blade", 1), (r"^后轮|rear[ _-]?wheel", -1)):
        positions = [
            (a[direction] + b[direction]) * 0.5
            for p in pieces
            if re.search(key, p.label, re.I)
            for a, b in [p.extent()]
        ]
        if positions and abs(np.mean(positions)) > 0.06 * extent[direction]:
            return ("+" if np.mean(positions) * sign > 0 else "-") + "XYZ"[direction]
    return "+" + "XYZ"[direction]


def orientation_basis(axis):
    basis = np.eye(3, dtype="f") if axis.endswith("Z") else np.array([[0, 0, -1], [0, 1, 0], [1, 0, 0]], dtype="f")
    if axis.startswith("-"):
        basis[[0, 2]] *= -1
    return basis


def _labeled(doc, data, axis="auto"):
    """根据可分离的网格、轴向、外圆和地面高度联合识别，不使用文件名匹配车型。"""
    pieces = list(parts(doc, data))
    _check(0 < len(pieces) <= 4096 and axis in ("auto", "+X", "-X", "+Z", "-Z"))
    low = np.min([q.xyz.min(0) for q in pieces], axis=0)
    high = np.max([q.xyz.max(0) for q in pieces], axis=0)
    extent = high - low
    origin = (low + high) * 0.5
    origin[1] = low[1]
    for q in pieces:
        q.xyz[:] -= origin
    axis = _orientation(pieces, extent, axis)
    basis = orientation_basis(axis)
    width, height, length = map(float, np.abs(basis) @ extent)
    _check(0.04 < length < 24 and 0.15 * length < width < 1.8 * length and 0.045 * length < height < 3 * length)
    tires, remainder = [], []
    for p in pieces:
        p.arrays["POSITION"] = p.xyz @ basis.T
        if "NORMAL" in p.arrays:
            p.arrays["NORMAL"] = p.arrays["NORMAL"] @ basis.T
        if not _matches(p) or p.extent()[0][1] > 0.02 * length:
            remainder.append(p)
            continue
        restored = _fork_rollers(p, length)
        if restored:
            tires.extend(restored)
            continue
        for q in _split(p):
            tire = _tire(q, length)
            if tire:
                _check(len(tires) < 16)
                tires.append(tire)
            else:
                remainder.append(q)
    _check(2 <= len(tires) <= 16)
    tires.sort(key=lambda t: (-round(float(t.center[2]) / length, 2), -float(t.center[0])))
    body = [p for p in remainder if not _attach(p, tires)]
    _check(body and not any(_matches(q) and q.extent()[0][1] < 0.002 * length for q in body))
    centers = np.array([t.center for t in tires])
    _check(centers[:, 0].min() < -0.12 * width and centers[:, 0].max() > 0.12 * width)
    for i, t in enumerate(tires):
        _check(all(np.linalg.norm(centers[i] - c) > 0.15 * t.radius for c in centers[:i]))
    z = centers[:, 2]
    fixed = [t for t in tires if not _CASTER.search(t.label)]
    back = [t for t in fixed if "驱动轮" not in t.label and "drive" not in t.label.lower()]
    load = [t for t in tires if t.roller_material is not None]
    if load:
        back = load
    has_drive = any("驱动轮总成" in t.label for t in tires)
    rear = (has_drive or load and len(fixed) == len(load) + 1) and back and np.mean([t.center[2] for t in back]) > 0
    if len(fixed) >= 2 and np.ptp([q.center[2] for q in fixed]) < 0.06 * length:
        mode = "differential"
        anchor = float(np.mean([q.center[2] for q in fixed]))
    elif rear:
        mode, anchor = "rear", float(np.mean([t.center[2] for t in back]))
    elif len(fixed) > 4 or any("drive_unit" in t.label.lower() for t in fixed):
        mode, anchor = "opposed", float((z.max() + z.min()) / 2)
    else:
        mode, anchor = "front", float(z.min())
    # 叉体在原件中有时贴地放置。移动演示只给独立的钢叉留出小的运输间隙。
    raised = False
    for p in body:
        if re.match(r"^货叉(?:\.|\s|$)", p.label) and p.extent()[0][1] < 0.003 * length and "叉" in p.mat_name:
            p.xyz[:, 1] += 0.010 * length
            raised = True
    _check(min(p.xyz[:, 1].min() for p in body) > 0.00015 * length)
    return dict(size=(width, height, length), mode=mode, anchor=anchor, axis=axis, raised=raised), body, tires


def _separate_motor(tire):
    """内侧同轴长筒和它的端盖跟转向架走。轮圈、外侧装饰盖仍绕轮轴滚动。"""
    x = float(tire.center[0])
    r = tire.radius
    half = 0.5 * tire.thickness
    if abs(x) < 2 * r or len(tire.rollers) < 2 or tire.trail:
        return
    inner = []
    for part in tire.rollers[1:]:
        depth = (x - part.xyz[:, 0]) * np.sign(x)
        near, far = depth.min(), depth.max()
        if near < half - 0.12 * r:
            continue
        radius = np.linalg.norm(part.xyz[:, 1:] - tire.center[1:], axis=1).max()
        if radius < 0.6 * r:
            inner.append((part, near, far, radius))
    cases = [
        (lo, hi, rad) for _, lo, hi, rad in inner if hi - lo > 0.65 * r and hi > half + 0.5 * r and rad > 0.25 * r
    ]
    if len(cases) != 1:
        return
    lo, hi, rad = cases[0]
    fixed = {id(p) for p, a, b, d in inner if lo - 0.02 * r <= a and b <= hi + 0.02 * r and d <= rad + 0.04 * r}
    tire.carrier.extend(p for p in tire.rollers if id(p) in fixed)
    tire.rollers[:] = [p for p in tire.rollers if id(p) not in fixed]


def identify(doc, data, axis="auto"):
    try:
        result = _labeled(doc, data, axis)
    except ValueError:
        # 原件可能按材质而非按轮组分层。重读未旋转网格，绝不对半装配的数据重复变换。
        from . import wheel_islands

        result = wheel_islands.identify(list(parts(doc, data)), axis)
    if result[0]["mode"] == "rear":
        from . import steering_unit

        if steering_unit.attach(result[1], result[2], result[0]["size"][2]):
            result[0]["centeredDrive"] = True
    elif result[0]["mode"] == "opposed":
        from . import steering_unit

        steering_unit.opposed(result[1], result[2], result[0]["size"][2])
    for tire in result[2]:
        _separate_motor(tire)
    return result
