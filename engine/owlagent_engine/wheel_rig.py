"""将低矮四轮或六轮搬运机器人的单体 GLB 转成可动画展示件，不能确认结构时原样交付。"""
import base64
import json
from pathlib import Path
import re
import struct

from . import media_budget

_VEHICLE = re.compile(r"(?<![a-z])(?:AGV|AMR)(?![a-z])|搬运(?:车|机器人)|潜伏式.{0,5}车|warehouse robot", re.I)
_WHEELS = re.compile(
    r"独立(?:转动|旋转|运动|驱动轮)|(?:车轮|轮胎|轮子).{0,8}(?:分离|转动|滚动|独立|旋转)|"
    r"分离.{0,4}车轮|底盘.{0,5}(?:细节|精细|细化)|wheel rig|rolling wheels|"
    r"independent(?:ly)? (?:rotating |driven )?wheels|wheels? (?:rotate|spin) independently", re.I)
_EXCLUDE = re.compile(
    r"履带|麦克纳姆|万向轮|叉车|[三八两二382]个?(?:车轮|轮)|(?:two|three|eight|2|3|8)[- ]wheel|"
    r"tracked|mecanum|forklift|(?:no|without) (?:rolling |rotating |independent )?wheels|(?:不(?:要|需|用|允许)|禁止|无需|请勿).{0,6}(?:动画|转动|旋转|分离|运动)|"
    r"保留原(?:有)?(?:结构|模型|轮|底盘|车轮|样)|保持原样|静态|static|no animation", re.I)
_UNIT = (r"\s*(?:[个只]\s*)?(?:(?:可|能)?(?:独立|分别|单独)(?:转动|旋转|滚动|驱动)?的?)?"
         r"(?:驱动轮|车轮|轮)|[- ]+(?:(?:independently |independent )?(?:rotating |rolling |driven )?)wheel")
_COUNT = re.compile(rf"(?<!\d)([四六46]|(?<![a-z])(?:four|six))(?:{_UNIT})", re.I)
_EACH = re.compile(rf"(?:左右(?:两侧)?|两侧|两边|每侧|每边)\s*(?:各|均|有|配备)?\s*([两二三23])(?={_UNIT})")
_CONVERT = re.compile(r"(?:改(?:为|成)|换(?:成|为)|转为|调整为|变成|改装成|convert(?:ed)?\b[^,;.!?\n]{0,56}\bto)\s*$", re.I)


def _wheel_text(args):
    # 先把“左右各两轮”换成总数，避免误判成两轮结构。
    return _EACH.sub(lambda m: "四" if m[1] in "二两2" else "六", str(args.get("prompt") or ""))


def wheel_count(args):
    """没有唯一目标时保留源模型的轴数。"""
    explicit = args.get("wheel_count")
    if explicit is not None:
        if explicit not in (4, 6):
            raise ValueError("仅支持四轮或六轮搬运车。")
        return int(explicit)
    text = _wheel_text(args)
    # “六轮改成四个独立转动的轮胎”只取目标轮数。
    counts, targets = set(), set()
    for hit in _COUNT.finditer(text):
        n = 4 if hit[1].lower() in ("四", "4", "four") else 6
        counts.add(n)
        if _CONVERT.search(text[:hit.start()]):
            targets.add(n)
    values = targets or counts
    return next(iter(values)) if len(values) == 1 else None


def requested(args):
    mode = args.get("wheel_rig")
    count = wheel_count(args)
    text = _wheel_text(args)
    fmt = str(args.get("fileformat") or "glb").strip().lower()
    if mode is not None and not isinstance(mode, bool):
        raise ValueError("车轮动画请使用布尔值。")
    if (mode or (mode is None and count and args.get("wheel_count") is not None)) and fmt != "glb":
        raise ValueError("可独立转动的车轮需要 GLB 格式。还未提交生成。")
    return mode if mode is not None else bool(fmt == "glb" and not _EXCLUDE.search(text)
                                              and (args.get("wheel_count") or (_VEHICLE.search(text) and _WHEELS.search(text))))


def _check(ok):
    if not ok:
        raise ValueError("未确认四轮或六轮搬运车结构")


def _unpack(blob, *, allow_meshopt=False):
    magic, version, size, length, kind = struct.unpack_from("<4sIII4s", blob)
    _check(magic == b"glTF" and version == 2 and size == len(blob) and kind == b"JSON" and length < 2**22)
    data = json.loads(blob[20:20+length])
    bin_len, kind = struct.unpack_from("<I4s", blob, 20+length)
    _check(kind == b"BIN\0" and 28+length+bin_len == size)
    buffers = data["buffers"]
    _check((len(buffers) == 1 or (allow_meshopt and len(buffers) == 2
           and buffers[1].get("extensions", {}).get("EXT_meshopt_compression", {}).get("fallback") is True))
           and not any("uri" in f for f in data.get("images", []) + buffers)
           and len(data.get("images", [])) <= 32)
    return data, memoryview(blob)[28+length:]


def _array(data, payload, which):
    import numpy as np

    _check(isinstance(which, int) and 0 <= which < len(data["accessors"]))
    entry = data["accessors"][which]
    view = data["bufferViews"][entry["bufferView"]]
    _check("sparse" not in entry and view["buffer"] == 0 and entry["bufferView"] >= 0
           and view.get("byteOffset", 0) + view["byteLength"] <= len(payload))
    dtype = np.dtype({5121: "u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[entry["componentType"]])
    cols = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[entry["type"]]
    stride = view.get("byteStride", cols * dtype.itemsize)
    count = entry["count"]
    offset = entry.get("byteOffset", 0)
    _check(0 < count <= 3600000 and 0 <= offset and 0 <= view.get("byteOffset", 0)
           and stride >= cols * dtype.itemsize and (count-1)*stride + cols*dtype.itemsize + offset <= view["byteLength"])
    return np.ndarray((count, cols), dtype=dtype, offset=view.get("byteOffset", 0)+offset,
                      strides=(stride, dtype.itemsize), buffer=payload)


def _transform(node):
    import numpy as np

    if "matrix" in node:
        return np.array(node["matrix"], dtype=float).reshape((4, 4)).T
    x, y, z, w = node.get("rotation", (0, 0, 0, 1))
    a = np.eye(4)
    a[:3, :3] = [[1-2*(y*y+z*z), 2*(x*y-w*z), 2*(x*z+w*y)],
                 [2*(x*y+w*z), 1-2*(x*x+z*z), 2*(y*z-w*x)],
                 [2*(x*z-w*y), 2*(y*z+w*x), 1-2*(x*x+y*y)]]
    a[:3, :3] *= node.get("scale", (1, 1, 1))
    a[:3, 3] = node.get("translation", (0, 0, 0))
    return a


def _mesh(data, blob):
    import numpy as np

    ids = data["scenes"][data.get("scene", 0)]["nodes"]
    world = np.eye(4)
    for _ in range(12):
        _check(len(ids) == 1)
        node = data["nodes"][ids[0]]
        world = world @ _transform(node)
        ids = node.get("children", [])
        if not ids:
            break
        _check("mesh" not in node)
    parts = data["meshes"][node["mesh"]]["primitives"]
    _check(not ids and len(parts) == 1)
    part = parts[0]
    attr = part["attributes"]
    _check(not part.get("targets") and part.get("mode", 4) == 4 and set(attr) <= {"POSITION", "TEXCOORD_0", "NORMAL", "TANGENT"})
    pos = _array(data, blob, attr["POSITION"])
    faces = _array(data, blob, part["indices"]).reshape((-1, 3))
    _check(pos.shape[1] == 3 and data["accessors"][part["indices"]]["type"] == "SCALAR")
    _check(pos.dtype == np.float32 and faces.dtype.kind == "u" and faces.max() < len(pos)
           and 100 <= len(pos) <= 1450000 and np.isfinite(pos).all())
    matrix = world[:3, :3]
    _check(np.linalg.det(matrix) > 1e-12)
    points = (pos @ matrix.T.astype("f")) + world[:3, 3].astype("f")
    points -= (points.max(0) + points.min(0)) * .5
    points[:, 1] -= points[:, 1].min()
    if np.ptp(points[:, 0]) > np.ptp(points[:, 2]):
        points = points[:, [2, 1, 0]] * np.array([-1, 1, 1], dtype="f")
        matrix = matrix[[2, 1, 0]] * np.array([[-1], [1], [1]])
    arrays = {"POSITION": points}
    if "NORMAL" in attr:
        arrays["NORMAL"] = _array(data, blob, attr["NORMAL"]) @ np.linalg.inv(matrix).astype("f")
    if "TEXCOORD_0" in attr:
        arrays["TEXCOORD_0"] = _array(data, blob, attr["TEXCOORD_0"])
    _check(all(len(a) == len(pos) and a.dtype == np.float32 and np.isfinite(a).all() for a in arrays.values()))
    _check(all(a.shape[1] == (2 if k == "TEXCOORD_0" else 3) for k, a in arrays.items()))
    if "material" in part:
        _check(0 <= part["material"] < len(data["materials"]))
    return arrays, faces, part.get("material")


def wheel_layout(points):
    """按两侧接地点估算轮距和轴距，用下半轮廓拟合共同滚动半径。坐标为 X 轴向、Y 高度、Z 行驶方向。"""
    import numpy as np

    width, height, length = map(float, np.ptp(points, axis=0))
    _check(.05 < length < 20 and .38 < width/length <= 1 and .14 < height/length < .69)
    x, y, z = points.T
    low = y < min(height * .075, length * .032)
    _check(low.sum() >= 16 and np.mean(abs(x[low]) > width*.25) > .94)
    sites, radii, rows = [], [], []
    for side in (-1, 1):
        outside = x*side > .25*width
        feet = np.flatnonzero(low & outside)
        order = feet[np.argsort(z[feet])]
        runs = np.split(order, 1+np.flatnonzero(np.diff(z[order]) > .065*length))
        _check(len(runs) in (2, 3))
        rows.append([])
        for foot in runs:
            _check(len(foot) >= 4 and y[foot].min() < .035*height)
            u = np.quantile(x[foot]*side, [.03, .97])
            v = np.quantile(z[foot], [.03, .97])
            _check(.018*length < np.ptp(v) < .27*length)
            center = float(v.mean())
            sites.append((float(u.mean()), float(np.ptp(u))))
            rows[-1].append(center)
            offset = z - center
            arc = outside & (y > .012*length) & (y < .06*length) & (abs(offset) < .135*length)
            _check(arc.sum() > 4)
            radii.append(float(np.quantile((offset[arc]**2 + y[arc]**2)/(2*y[arc]), .84)))
    _check(len(rows[0]) == len(rows[1]) and np.max(np.ptp(rows, axis=0)) < .06*length)
    stations = np.mean(rows, axis=0)
    track, thick = np.median(sites, axis=0)
    axle = float(np.ptp(stations)*.5)
    _check(np.ptp(sites, axis=0)[0] < .06*width and .16*length < axle < .44*length)
    _check(abs(stations[0] + stations[-1]) < .1*length)
    if len(stations) == 3:
        _check(abs(stations[1]) < .08*length)
    cap = min(.158*length, .307*height, (.5*length-axle)*.88, axle*(.436 if len(stations)==3 else .64))
    _check(.035*length < cap and .025 < np.median(radii)/length < .24)
    radius = min(cap, max(float(np.median(radii)), min(.087*length, height*.225)))
    thick = float(np.clip(thick, radius*.55, min(.19*width, radius*.87)))
    track = float(np.clip(track, width*.32, width*.5-thick*.44))
    return (width, height, length, track, axle, radius, thick), 2*len(stations)


def _clip(arrays, faces, height):
    """在接缝处切平车壳，按边插值原有法线和 UV，保留原材质。"""
    import numpy as np

    pos = arrays["POSITION"]
    above = pos[:, 1] >= height
    selected = above[faces]
    count = selected.sum(axis=1)
    remap = np.cumsum(above, dtype=np.int32) - 1
    out = {k: [v[above]] for k, v in arrays.items()}
    indices = [remap[faces[count == 3]]]
    total = int(above.sum())
    for n in (1, 2):
        subset = faces[count == n]
        if not len(subset):
            continue
        corner = (above[subset] == (n == 1)).argmax(axis=1)
        a, b, c = np.take_along_axis(subset, (corner[:, None] + np.arange(3)) % 3, axis=1).T
        start = total + np.arange(len(subset), dtype=np.int32)
        stop = start + len(subset)
        total += 2 * len(subset)
        for other in (b, c):
            t = ((height - pos[a, 1]) / (pos[other, 1] - pos[a, 1]))[:, None]
            for k, values in arrays.items():
                out[k].append(values[a] * (1-t) + values[other] * t)
        if n == 1:
            indices.append(np.column_stack([remap[a], start, stop]))
        else:
            indices.extend((np.column_stack([start, remap[b], remap[c]]),
                            np.column_stack([start, remap[c], stop])))
    out = {k: np.concatenate(v) for k, v in out.items()}
    _check(total > above.sum() and total - above.sum() >= 12)
    if "NORMAL" in out:
        normal = out["NORMAL"]
        normal /= np.linalg.norm(normal, axis=1, keepdims=True).clip(1e-9)
    return out, np.concatenate(indices), out["POSITION"][above.sum():]


class _GLB:
    def __init__(self, original, payload):
        keep = ("materials", "textures", "images", "samplers", "extensionsUsed", "extensionsRequired")
        self.doc = {k: original[k] for k in keep if k in original}
        self.doc.update(asset={"version": "2.0", "generator": "OwlAgent industrial preview"},
                        scenes=[{"nodes": [0]}], scene=0, nodes=[], meshes=[], bufferViews=[], accessors=[])
        self.bin = bytearray()
        for image in self.doc.get("images", []):
            view = original["bufferViews"][image["bufferView"]]
            start, size = view.get("byteOffset", 0), view["byteLength"]
            _check(0 <= start < start + size <= len(payload) and size + len(self.bin) < 96*1024*1024)
            image["bufferView"] = self.view(payload[start:start+size])

    def view(self, buffer):
        views = self.doc["bufferViews"]
        views.append({"buffer": 0, "byteOffset": len(self.bin), "byteLength": len(buffer)})
        self.bin.extend(buffer)
        self.bin.extend(b"\0" * (-len(self.bin) % 4))
        return len(views)-1

    def acc(self, array, *, index=False, bounds=False):
        import numpy as np

        data = np.asarray(array)
        cols = data.shape[1] if data.ndim == 2 and not index else 1
        data = data.reshape((-1, cols))
        typ, kind = ("<u2", 5123) if index and data.max() <= 65535 else ("<u4", 5125) if index else ("<f4", 5126)
        data = np.ascontiguousarray(data, dtype=typ)
        entry = dict(bufferView=self.view(data.tobytes()), componentType=kind, count=len(data),
                     type={1: "SCALAR", 2: "VEC2", 3: "VEC3", 4: "VEC4"}[cols])
        if bounds:
            entry.update(min=data.min(0).tolist(), max=data.max(0).tolist())
        items = self.doc["accessors"]
        items.append(entry)
        return len(items)-1

    def mesh(self, name, parts):
        primitives = []
        for arrays, faces, material in parts:
            attrs = {k: self.acc(a, bounds=k == "POSITION") for k, a in arrays.items()}
            entry = {"attributes": attrs, "indices": self.acc(faces, index=True)}
            if material is not None:
                entry["material"] = material
            primitives.append(entry)
        self.doc["meshes"].append(dict(name=name, primitives=primitives))
        return len(self.doc["meshes"])-1

    def node(self, name, parent=None, **fields):
        nodes = self.doc["nodes"]
        index = len(nodes)
        nodes.append(dict(name=name, **fields))
        if parent is not None:
            nodes[parent].setdefault("children", []).append(index)
        return index

    def export(self):
        self.doc["buffers"] = [{"byteLength": len(self.bin)}]
        meta = json.dumps(self.doc, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        meta += b" " * (-len(meta) % 4)
        header = struct.pack("<4sIII4s", b"glTF", 2, 28+len(meta)+len(self.bin), len(meta), b"JSON")
        return b"".join((header, meta, struct.pack("<I4s", len(self.bin), b"BIN\0"), self.bin))


def rebuild(blob, count=None, *, motion=None, seconds=4):
    """不引入外部模型或模板。原车上部沿用原图 UV，行走机构按实测轮位装配。"""
    import numpy as np
    from . import vehicle_assembly

    data, payload = _unpack(blob)
    _check(not data.get("animations") and not data.get("skins"))
    arrays, faces, material = _mesh(data, payload)
    size, found = wheel_layout(arrays["POSITION"])
    _check(count in (None, found) or (count == 4 and found == 6))
    count = count or found
    axles = (-1, 1) if count == 4 else (-1, 0, 1)
    width, height, length, track, axle, radius, tread = size
    cut = 2.23*radius
    hull, indices, edge = _clip(arrays, faces, cut)
    _check(np.ptp(edge[:, 0]) > .66*width and np.ptp(edge[:, 2]) > .65*length)
    center = .5*(edge.min(0) + edge.max(0))
    center[1] = 0
    hull["POSITION"] -= center
    model = _GLB(data, payload)
    return vehicle_assembly.carrier(model, hull, indices, material, size, edge, axles, found, motion or {}, seconds)


def receipt(result):
    if result == "converted":
        return "原模型有六轮，已按四轮要求重建底盘，四轮可独立转动。含直行演示，仅供展示。"
    if result in ("fitted", "six"):
        return f"已重建底盘和{'六' if result == 'six' else '四'}个可独立转动的车轮，含直行演示，仅供展示。"
    return "未能完成轮组装配。请检查是否为静态单体的四轮或六轮搬运车 GLB。已保留原模型。"


def finish(file, status=None, count=None, *, staged=None):
    if file.get("ext", "glb") == "glb" and (staged or file.get("b64")):
        try:
            with media_budget.slot("wheel-rig", min(2, media_budget.video_jobs()), status, idle_timeout=45):
                data = rebuild(Path(staged).read_bytes() if staged else base64.b64decode(file["b64"], validate=True), count)
                doc, _ = _unpack(data)
                spec = doc["nodes"][0]["extras"]
                kind = "six" if spec["wheelCount"] == 6 else "converted" if spec["sourceWheels"] == 6 else "fitted"
            if staged:
                path = Path(staged)
                tmp = path.with_suffix(".rig")
                with tmp.open("xb") as out:
                    out.write(data)
                tmp.replace(path)
                return {**file, "bytes": len(data), "wheelResult": kind}
            return {**file, "b64": base64.b64encode(data).decode("ascii"), "wheelResult": kind}
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, ArithmeticError, OSError, ImportError,
                MemoryError, RuntimeError, struct.error):
            pass  # 原模型可能已绑定、具有外部资源或几何不符合。绝不因此触发重新计费。
    return {**file, "wheelResult": "original"}
