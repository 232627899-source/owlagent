"""用几何证据区分轮毂、转向架和固定车身。测试不需要厂商模型或 Blender。"""

import unittest

import numpy as np

from owlagent_engine import (
    caster_profiles,
    drive_geometry,
    steering_unit,
    vehicle_assembly,
    vehicle_import as source,
    wheel_islands,
    wheel_variants,
    wheel_wells,
)
from tests.test_original_vehicle import plate, ring


def drum(center, radius, width, *, upright=False, count=32, label="body"):
    x, y, z = center
    piece = ring(x, z, radius, width, count=count)
    piece.label = label
    if upright:
        v = piece.xyz
        piece.arrays["POSITION"] = np.column_stack([x + v[:, 1] - radius, y + x - v[:, 0], v[:, 2]])
    else:
        piece.xyz[:, 1] += y - radius
    return piece


def join(*parts):
    pts, faces, start = [], [], 0
    for p in parts:
        pts.append(p.xyz)
        faces.append(p.faces + start)
        start += len(p.xyz)
    return source.Part(parts[0].label, {"POSITION": np.vstack(pts)}, np.vstack(faces), 0, "钢")


def fork(center, size):
    cube = np.array([(a, b, c) for a in (-1, 1) for b in (-1, 1) for c in (-1, 1)])
    v = center + cube * np.array(size) * 0.5
    f = np.array(
        [
            [0, 1, 3],
            [0, 3, 2],
            [4, 6, 7],
            [4, 7, 5],
            [0, 4, 5],
            [0, 5, 1],
            [2, 3, 7],
            [2, 7, 6],
            [0, 2, 6],
            [0, 6, 4],
            [1, 5, 7],
            [1, 7, 3],
        ]
    )
    return source.Part("casters", {"POSITION": v}, f, 0, "钢")


class SteeringUnit(unittest.TestCase):
    def test_only_a_complete_lug_pattern_can_set_the_motor_axis(self):
        label = "驱动轮总成"
        center = np.array([0.0, 0.100, -0.7])
        plate_part = drum([-0.010, 0.283, -0.700], 0.094, 0.004, upright=True, count=64, label=label)
        pieces = [plate_part, drum([-0.055, 0.090, -0.700], 0.045, 0.04), drum([-0.046, 0.18, -0.7], 0.027, 0.025)]
        bolts = [
            drum([0.028, 0.090 + 0.035 * np.cos(t), -0.7 + 0.035 * np.sin(t)], 0.005, 0.021)
            for t in np.arange(5) * np.pi * 0.4
        ]
        for complete in (False, True):
            motor = join(*pieces, *(bolts if complete else bolts[:-1]))
            tread = drum(center, 0.1, 0.07)
            tire = source.Tire(center.copy(), 0.100, 0.070, label, [tread, drum(center, 0.065, 0.05)], [motor])
            self.assertEqual(steering_unit._indexed_drive(tire, 1.9), complete)
            if not complete:
                self.assertIsNone(tire.kingpin)
                self.assertEqual((len(tire.carrier), len(tire.rollers)), (1, 2))
                continue
            self.assertAlmostEqual(tire.kingpin, -0.01, places=6)
            self.assertEqual(len(tire.rollers), 7)
            hubs = np.array([steering_unit._bounds(x)[0] for x in tire.rollers[2:]])
            np.testing.assert_allclose(hubs.mean(0)[1:], center[1:], atol=1e-6)
            self.assertTrue(all(max(p.xyz[:, 0]) < 0.036 for p in tire.rollers[2:]))
            self.assertEqual(len(tire.carrier), 3)
            self.assertAlmostEqual(steering_unit._bounds(tire.carrier[-1])[0][1], 0.283, places=6)

    def test_axle_needs_a_seat_two_sides_and_coaxial_motors(self):
        tire = source.Tire(np.array([0.0, 0.1, 0.0]), 0.1, 0.06, "drive_unit", [ring(0, 0, 0.1, 0.06)], [])
        parts = [
            drum([0, 0.235, 0], 0.09, 0.01, upright=True),
            drum([0, 0.1, 0], 0.06, 0.056),
            drum([0, 0.1, 0], 0.018, 0.078),
            drum([0.045, 0.1, 0], 0.033, 0.03),
            drum([0.069, 0.1, 0], 0.023, 0.018),
            drum([-0.038, 0.153, 0], 0.064, 0.012),
            drum([0.038, 0.153, 0], 0.064, 0.012),
        ]
        inventory = [(p, *steering_unit._bounds(p)) for p in parts]
        for i in range(len(inventory)):
            self.assertIsNone(steering_unit._axle(inventory[:i] + inventory[i + 1 :], [tire]))
        hubs, swivel, trail = steering_unit._axle(inventory, [tire])
        self.assertAlmostEqual(trail, 0.0)
        self.assertEqual(len(hubs), 1)
        self.assertIs(hubs[0][1], parts[1])
        self.assertCountEqual([id(p) for p in swivel], [id(p) for p in parts if p is not parts[1]])

    def test_twins_restore_pivot_without_clipping_the_inner_sidewalls(self):
        for direction in (1, -1):
            for ambiguous in (False, True):
                tires = [
                    source.Tire(
                        np.array([x, 0.032, 0.542]), 0.032, 0.018, "casters", [ring(x, 0.542, 0.032, 0.018)], []
                    )
                    for x in (0.351, 0.309)
                ]
                seat = drum([0.33, 0.038, 0.542 + 0.018 * direction], 0.016, 0.006, upright=True, label="casters")
                arm = fork([0.33, 0.052, 0.542 + 0.006 * direction], [0.022, 0.028, 0.05])
                body = [join(seat, arm), plate()]
                if ambiguous:
                    body.append(seat)
                found = steering_unit.twins(body, tires, [0.33, 0.33], 1.48)
                if ambiguous:
                    self.assertFalse(found)
                    self.assertEqual(tires[0].trail, 0.0)
                    self.assertFalse(tires[0].carrier)
                    continue
                self.assertEqual(found, {0})
                self.assertEqual(len(body), 1)
                collar, bracket = tires[0].carrier
                self.assertGreater(collar.xyz[:, 1].min(), max(t.rollers[0].xyz[:, 1].max() for t in tires))
                self.assertLess(collar.xyz[:, 1].min(), bracket.xyz[:, 1].max())
                for t in tires:
                    self.assertAlmostEqual(t.trail, 0.018, places=6)
                    self.assertAlmostEqual(t.initial, np.pi if direction < 0 else 0.0)
                    self.assertAlmostEqual(t.center[2] + t.trail, 0.542 + 0.018 * direction, places=6)
                    np.testing.assert_allclose(t.rollers[0].xyz.mean(axis=0), t.center, atol=1e-6)

    def test_axle_follows_the_yoke_only_when_its_span_matches(self):
        label = "drive_unit_front"
        tire = source.Tire(np.array([0.052, 0.045, 0.255]), 0.045, 0.03, label, [], [])
        shaft = drum([0.0, 0.045, 0.255], 0.009, 0.080, label=label)
        other = drum([0.0, 0.045, 0.255], 0.009, 0.080, label="body")
        body = [other, shaft]
        for gap in (0.03, 0.100):
            self.assertFalse(wheel_wells._axle_rod(body, tire, (0.0, 0.255), gap))
        self.assertTrue(wheel_wells._axle_rod(body, tire, (0.0, 0.255), 0.074))
        self.assertIs(tire.carrier[0], shaft)
        self.assertEqual(len(body), 1)
        self.assertIs(body[0], other)

    def test_rear_cover_is_preserved_only_if_a_real_overlap_is_found(self):
        def sample(z):
            tire = source.Tire(
                np.array([0.0, 0.1, -0.94]),
                0.1,
                0.07,
                "drive",
                [ring(0.0, -0.94, 0.1, 0.07)],
                [drum([0.0, 0.12, -0.94], 0.04, 0.105)],
                kingpin=0.0,
            )
            lamp = fork([0.0, 0.113, z], [0.028, 0.018, 0.005])
            lamp.mat_name = "青色灯带"
            panel = fork([0.0, 0.10, z], [0.04, 0.016, 0.007])
            lamp.label = panel.label = "后罩"
            return tire, lamp, panel

        dims = (1.0, 0.58, 2.1)
        for z, case in [(-1.048, "gap"), (-1.012, "no_lamp"), (-1.012, "nearby"), (-1.012, "real")]:
            tire, lamp, panel = sample(z)
            before = [p.xyz.copy() for p in [lamp, panel] + tire.rollers + tire.carrier]
            if case == "no_lamp":
                lamp.mat_name = "油漆"
            tires = [tire]
            if case == "nearby":
                other = sample(z)[0]
                other.center[0] = 0.18
                tires.append(other)
            delta = wheel_wells.seat_drive([lamp, panel], tires, dims, 0.7)
            if case == "real":
                self.assertAlmostEqual(delta, 0.0465, places=6)
                self.assertIn("46.5", vehicle_assembly.changes({"driveInset": delta}))
            else:
                self.assertEqual(delta, 0.0)
            self.assertAlmostEqual(tire.center[2], -0.94 + delta)
            for i, p in enumerate([lamp, panel] + tire.rollers + tire.carrier):
                np.testing.assert_allclose(p.xyz, before[i] + [0.0, 0.0, delta if i >= 2 else 0.0], atol=1e-7)

    def test_swept_tire_volume_preserves_uv_normals_and_untouched_panels(self):
        tire = source.Tire(np.array([0.0, 0.025, 0.21]), 0.025, 0.014, "casters", [ring(0.0, 0.21)], [])
        panel = plate()
        panel.arrays["NORMAL"] = np.tile([0.0, -1.0, 0.0], (4, 1))
        panel.arrays["TEXCOORD_0"] = panel.xyz[:, ::2] + 0.5
        outside = plate()
        outside.xyz[:, 1] = 0.18
        envelope = wheel_wells._envelope(tire, 0.0, -0.21, 1.0, 0.001)
        self.assertFalse(wheel_wells._cut_envelope(outside, *envelope))
        self.assertEqual(len(outside.faces), 2)
        self.assertTrue(wheel_wells._cut_envelope(panel, *envelope))
        np.testing.assert_allclose(panel.arrays["TEXCOORD_0"], panel.xyz[:, ::2] + 0.5, atol=1.0e-6)
        np.testing.assert_allclose(np.linalg.norm(panel.arrays["NORMAL"], axis=1), 1.0, atol=1.0e-6)
        self.assertEqual(len(np.unique(panel.faces)), len(panel.xyz))
        surface = panel.xyz[panel.faces][:, :, (0, 2)] - [0.0, 0.21]
        self.assertAlmostEqual(wheel_wells._covered_area(surface, np.array([0.005, 0.014])), 0.0, places=8)
        # 退让了开口，同时保留开口之外四角的面。
        np.testing.assert_allclose(np.min(panel.xyz, axis=0), [-0.35, 0.012, -0.44], atol=1e-12, rtol=0)
        np.testing.assert_allclose(np.max(panel.xyz, axis=0), [0.35, 0.012, 0.44], atol=1e-12, rtol=0)

    def test_steering_override_cannot_pivot_an_original_fixed_axle(self):
        from owlagent_engine import vehicle_film, wheel_rig

        m = wheel_rig._GLB({"materials": [{"name": "聚氨酯"}, {"name": "金属"}]}, b"")
        root = m.node("Base")
        p = fork([0.0, 0.155, 0.0], [0.4, 0.2, 0.8])
        m.node("body", root, mesh=m.mesh("body", [(p.arrays, p.faces, 1)]))
        for x in (-0.165, 0.165):
            for z in (-0.26, 0.26):
                roller = ring(x, z, 0.05, 0.041, count=64)
                name = ("前轮" if z > 0 else "后轮") + ("左" if x < 0 else "右")
                m.node(name, root, mesh=m.mesh(name, [(roller.arrays, roller.faces, 0)]))
        blob = m.export()
        out, n = vehicle_film.prepare(blob, None, None, {"drive_path": "s_curve"}, 3.0)
        self.assertEqual(n, 4)
        doc, data = wheel_rig._unpack(out)
        extras = doc["nodes"][0]["extras"]
        self.assertEqual(extras["autoMode"], "front")
        self.assertIn("间隙", vehicle_assembly.changes(extras))
        for steering in ("rear", "opposed"):
            with self.assertRaisesRegex(vehicle_assembly.AssemblyError, "固定轮轴"):
                vehicle_film.prepare(out, None, None, {"drive_path": "left", "steering": steering}, 3.0)
        changed, _ = vehicle_film.prepare(out, None, None, {"drive_path": "left", "steering": "front"}, 3.0)
        self.assertEqual(wheel_rig._unpack(changed)[0]["nodes"][0]["extras"]["drivePath"], "left")
        for key, invalid in [("driveInset", "1"), ("twinSeats", 3), ("wheelClearance", 1)]:
            with self.subTest(key=key):
                doc, data = wheel_rig._unpack(out)
                doc["nodes"][0]["extras"][key] = invalid
                with self.assertRaises(ValueError):
                    vehicle_assembly.validate(doc, data)


class WheelVariants(unittest.TestCase):
    def test_weld_only_when_requested_for_contact_seams(self):
        a = drum((0.0, 0.12, 0.0), 0.12, 0.06)
        b = drum((0.06, 0.12, 0.0), 0.12, 0.06)
        packed = join(a, b)
        self.assertEqual(len(list(wheel_islands._islands(packed, 2.0))), 1)
        separate = list(wheel_islands._islands(packed, 2.0, weld=False))
        self.assertEqual(len(separate), 2)
        self.assertEqual(sum(len(p.faces) for p in separate), len(packed.faces))

    def test_rotated_tread_requires_hub_motor_and_pin_evidence(self):
        center = np.array([0.0, 0.12, -0.46])
        straight = drum(center, 0.12, 0.08, count=96)
        wheel = source._tire(straight, 2.0)
        other = drum(center, 0.12, 0.08, count=96)
        self.assertIsNone(wheel_variants._turn_axis(other, wheel, 2.0))
        a = np.deg2rad(130.52)
        c, s = np.cos(a), np.sin(a)
        other.xyz[:] = (other.xyz - center) @ np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]]) + center
        basis, found, r = wheel_variants._turn_axis(other, wheel, 2.0)
        np.testing.assert_allclose(found, center, atol=0.00004)
        self.assertAlmostEqual(r, 0.12, places=4)
        self.assertAlmostEqual(np.ptp(((other.xyz - center) @ basis)[:, 0]), 0.08, places=4)
        tires = [wheel] + [source._tire(drum((x, 0.09, 0.5), 0.09, 0.055), 2.0) for x in (-0.2, 0.2)]
        body = [other]
        self.assertFalse(wheel_variants.separate_pose(body, tires, [other], 2.0))
        self.assertIs(body[0], other)
        self.assertIs(wheel.rollers[0], straight)
        self.assertIsNone(wheel.kingpin)

    def test_trim_only_vertical_body_web_inside_wheel_well(self):
        left = fork([0.12, 0.17, 0.0], [0.045, 0.22, 0.05])
        rim = fork([0.55, 0.17, 0.0], [0.055, 0.22, 0.05])
        body = join(left, rim)
        raw = body.xyz[body.faces].copy()
        body.arrays["TEXCOORD_0"] = body.xyz[:, ::2].copy()
        body.arrays["NORMAL"] = np.tile([[0.0, 0.0, 1.0]], (len(body.xyz), 1))
        args = (np.zeros(2), np.full(2, 0.28), 0.09, 0.24, 0.12)
        wheel_wells._trim_webs(body, *args)
        np.testing.assert_array_equal(body.xyz[body.faces], raw)
        body.label = "body"
        wheel_wells._trim_webs(body, *args)
        tri = body.xyz[body.faces]
        inside = tri[tri[:, :, 0].max(1) < 0.4]
        self.assertGreater(len(inside), 2)
        self.assertTrue(((inside[:, :, 1].min(1) >= 0.24 - 1e-6) | (inside[:, :, 1].max(1) <= 0.09 + 1e-6)).all())
        np.testing.assert_array_equal(tri[tri[:, :, 0].min(1) > 0.4], rim.xyz[rim.faces])
        np.testing.assert_allclose(body.arrays["TEXCOORD_0"], body.xyz[:, ::2])
        np.testing.assert_allclose(np.linalg.norm(body.arrays["NORMAL"], axis=1), 1.0)

    def test_steering_bridge_sits_between_existing_surfaces(self):
        for side in (-1, 1):
            x = 0.45 * side
            t = source._tire(drum((x, 0.1, 0.0), 0.1, 0.075), 2.0)
            t.kingpin = x
            t.carrier = [fork([x + side * 0.077, 0.15, 0.0], [0.04, 0.114, 0.055])]
            pin = drum((x, 0.242, 0.0), 0.021, 0.060, upright=True)
            seat = drum((x, 0.246, 0.0), 0.042, 0.022, upright=True)
            self.assertIsNone(wheel_variants.bearing(t, [seat]))
            mount = wheel_variants.bearing(t, [seat, pin])
            self.assertIsNotNone(mount)
            xyz = np.concatenate([p for group in mount.groups.values() for p, n, f in group])
            self.assertGreater(float(xyz[:, 1].min()), 0.1)
            self.assertAlmostEqual(xyz[:, 1].max(), 0.135, places=4)
            occupied = fork([x, 0.22, 0.0], [0.06, 0.032, 0.062])
            self.assertIsNone(wheel_variants.bearing(t, [pin, seat, occupied]))


class PartialCasters(unittest.TestCase):
    @staticmethod
    def capped():
        # 两只差速轮、一条横置胎冠和四个对称的开放上座。
        drives = [source._tire(drum([x, 0.09, 0.0], 0.09, 0.055), 1.13) for x in (-0.38, 0.38)]
        r = 0.0375
        shell = []
        seats = []
        for x in (-0.125, 0.125):
            for z in (-0.447, 0.447):
                t = np.arange(52) * (2 * np.pi / 52)
                xyz = np.concatenate(
                    [
                        np.stack(
                            [x + radius * r * np.cos(t), np.full(t.shape, h * r), z + radius * r * np.sin(t)], 1
                        )
                        for h, radius in [(0, 1.066), (1.0, 1.666), (1.8, 1.333)]
                    ]
                )
                shell.append(source.Part("body", {"POSITION": xyz}, np.array([[0, 1, 52]]), 0, "黑色"))
                seats.append(drum([x, 2.25 * r, z], 1.333 * r, 0.9 * r, upright=True, count=64))
        strip = drum([0.0, r, 0.0], r, 0.008, count=64)
        strip.arrays["POSITION"] = strip.xyz[:, [2, 1, 0]] + [0.105, 0.0, 0.463]
        return drives, seats, shell + [strip]

    def test_measured_tread_rolls_on_each_side_of_the_original_pivot(self):
        drives, seats, shell = self.capped()
        result = caster_profiles.restore(seats + shell, shell, drives, 1.13)
        self.assertIsNotNone(result)
        self.assertEqual(len(result), 8)
        self.assertEqual(sum(bool(q.initial) for q in result), 2)
        for a, b in zip(result[::2], result[1::2]):
            self.assertAlmostEqual(a.radius, 0.0375)
            self.assertAlmostEqual(a.center[0] - b.center[0], 0.032)
            self.assertAlmostEqual(a.trail, 0.020)
            self.assertFalse(wheel_wells.fixed_axle(a))
            self.assertAlmostEqual(abs(a.center[2] + a.trail), 0.447)
            self.assertAlmostEqual(abs(vehicle_assembly._pair_center(a, result, "differential")), 0.125)
        self.assertIn("示意", vehicle_assembly.changes({"profileCasters": True}))

    def test_never_infer_if_the_crown_is_missing_or_a_support_is_solid(self):
        drives, seats, shell = self.capped()
        for caps, parts in [(seats, shell[:-1]), (seats[1:], shell), (seats + [seats[0]], shell)]:
            self.assertIsNone(caster_profiles.restore(caps + parts, parts, drives, 1.13))
        seats[0].faces = np.vstack([seats[0].faces, np.argsort(seats[0].xyz[:, 1])[:3]])
        self.assertIsNone(caster_profiles.restore(seats + shell, shell, drives, 1.13))
        drives, seats, shell = self.capped()
        shell[-1].xyz[:, 0] += 0.009
        self.assertIsNone(caster_profiles.restore(seats + shell, shell, drives, 1.13))


class ContactProfiles(unittest.TestCase):
    def test_four_flat_contacts_are_not_four_wheels(self):
        feet = [
            drum([x, 0.013, z], 0.082, 0.026, upright=True)
            for x in (-0.26, 0.26)
            for z in (-0.38, 0.38)
        ]
        with self.assertRaisesRegex(vehicle_assembly.AssemblyError, "4 个扁平接地部件"):
            wheel_islands._axis(feet, np.array([0.8, 0.25, 1.0]), "auto")
        feet.append(drum([0, 0.12, 0], 0.12, 0.08))
        self.assertEqual(wheel_islands._axis(feet, np.array([0.8, 0.25, 1.0]), "auto"), "+Z")


class JoinedTread(unittest.TestCase):
    def test_one_axis_encloses_both_materials_in_either_order(self):
        # 一层在圆周顶底的采样较稀，两层单独测出的中心相差 0.2 mm。
        a = drum([0.24, 0.09, 0], 0.09, 0.05, count=28)
        b = drum([0.24, 0.09, 0], 0.09, 0.05, count=36)
        a.xyz[a.xyz[:, 1] < 0.0001, 1] += 0.0004
        for parts in ([a, b], [b, a]):
            tires, others = wheel_islands._cluster(parts, 1.0)
            self.assertEqual((len(tires), len(others)), (1, 0))
            t = tires[0]
            self.assertAlmostEqual(t.center[1], 0.09)
            self.assertAlmostEqual(t.radius, 0.09)
            for side in parts:
                radial = np.linalg.norm(side.xyz[:, 1:] - t.center[1:], axis=1)
                self.assertLessEqual(radial.max(), t.radius + 1e-8)


class SingleCasters(unittest.TestCase):
    @staticmethod
    def chassis():
        drives = [source._tire(drum([x, 0.075, 0], 0.075, 0.05), 1) for x in (-0.26, 0.26)]
        # 同一台车的脚轮可有不同初始方向，胎冠宽度与两肩外宽不同。
        corners = np.array(
            [
                [a, b]
                for a, b in (
                    (1.115, 1.25),
                    (0.94, 1.445),
                    (-0.94, 1.445),
                    (-1.115, 1.25),
                    (-1.115, -1.25),
                    (-0.94, -1.445),
                    (0.94, -1.445),
                    (1.115, -1.25),
                )
            ]
        )
        arc = np.linspace(-0.75 * np.pi, 0, 25)
        cap = np.stack(
            [np.column_stack([corners[:, 0], np.full(8, h), corners[:, 1]]) for h in (2.68, 2.81)]
        ).reshape(-1, 3)
        tread = np.array([(x, 1 + np.sin(t), 0.525 + np.cos(t)) for t in arc for x in (-0.36, 0.36)])
        faces = np.array([(i, i + 1, i + 2) for i in range(len(tread) - 2)])
        body = []
        angles = [2.22, -1.76, 0.52, -0.84]
        for (x, z), yaw in zip(((0.21, 0.38), (-0.21, 0.38), (0.21, -0.38), (-0.21, -0.38)), angles):
            pos = np.vstack([tread, [[0.65, 0.19, 0.525], [-0.65, 0.19, 0.525]], cap])

            def part(points):
                u, h, v = points.T
                p = np.column_stack((u * np.cos(yaw) - v * np.sin(yaw), h, -u * np.sin(yaw) - v * np.cos(yaw)))
                return source.Part(
                    "part",
                    {"POSITION": 0.0381 * p + [x, 0, z]},
                    faces if len(points) > 16 else np.array([[0, 1, 2]]),
                    1,
                    "原轮",
                )

            body.extend([part(pos), part(cap + [0, 0.27, 0])])
        return body, drives, angles

    def test_oblique_crown_recovers_measured_axis_and_pivot_with_clearance(self):
        body, drives, angles = self.chassis()
        before = [p.xyz.copy() for p in body]
        wheels, fixed = caster_profiles.restore_singles(body, drives, 1)
        self.assertEqual(len(wheels), 4)
        for wheel, yaw, plate in zip(wheels, angles, fixed[::2]):
            self.assertAlmostEqual(wheel.initial, yaw)
            self.assertAlmostEqual(wheel.thickness, 1.3 * 0.0381)
            self.assertAlmostEqual(wheel.radius, 0.0381)
            self.assertAlmostEqual(wheel.trail, 0.525 * 0.0381)
            self.assertAlmostEqual(wheel.center[0], wheel.kingpin)
            # 孔壁按三角形边核对，角点合格不代表两角之间不会擦碰主销。
            local = plate.xyz[:, ::2] - [wheel.kingpin, wheel.center[2] + wheel.trail]
            a = local[plate.faces]
            b = np.roll(a, -1, axis=1) - a
            t = np.clip(-np.sum(a * b, axis=2) / np.maximum(np.sum(b * b, axis=2), 1e-12), 0, 1)
            self.assertGreater(np.linalg.norm(a + t[:, :, None] * b, axis=2).min(), 0.25 * wheel.radius)
        for p, old in zip(body, before):
            np.testing.assert_array_equal(p.xyz, old)
        self.assertIn("示意", vehicle_assembly.changes({"singleCasters": True}))

    def test_no_fabricated_wheel_if_one_contact_is_a_foot_or_has_no_seat(self):
        body, drives, _ = self.chassis()
        for partial in (body[:-1], body[1:], body + [body[-1]]):
            self.assertIsNone(caster_profiles.restore_singles(partial, drives, 1))
        body[0].xyz[:50, 1] *= 0.15
        self.assertIsNone(caster_profiles.restore_singles(body, drives, 1))
        body, drives, _ = self.chassis()
        body[2].faces = np.array([[0, 2, 4]])
        self.assertIsNone(caster_profiles.restore_singles(body, drives, 1))


class SimpleCasters(unittest.TestCase):
    @staticmethod
    def caster():
        r = 0.03
        return source.Tire(
            np.array([0.22, r, 0.36]), r, 0.017, "caster_twins_1_1", [ring(0.22, 0.36, r, 0.017, count=16)], []
        )

    def test_underside_flange_follows_the_plate_not_the_separate_small_mount(self):
        lower, upper, top = plate(), plate(), plate()
        lower.xyz[:, [0, 2]] *= 0.028
        lower.xyz[:, 1] = 0.034
        upper.xyz[:, 1] = 0.0598
        top.xyz[:, 1] = 0.063
        hits = [(p, [0, 1]) for p in (top, lower, upper)]
        floor = wheel_wells._flange_level(hits, np.zeros(2), np.array([0.046, 0.045]), 0.034, 0.030)
        self.assertAlmostEqual(floor, 0.0598)
        # 两片大底板时始终取外侧，不能把轮罩塞到两块板之间。
        lower.xyz[:, [0, 2]] *= 8
        self.assertAlmostEqual(
            wheel_wells._flange_level(hits, np.zeros(2), np.array([0.046, 0.045]), 0.034, 0.030), 0.034
        )

    def test_prismatic_pair_keeps_axis_width_contact_and_bearing(self):
        tire = self.caster()
        details = {}
        self.assertEqual(
            drive_geometry.dress_rollers(
                [tire],
                [{"pbrMetallicRoughness": {"metallicFactor": 0.0, "baseColorFactor": [0.01, 0.01, 0.01, 1]}}],
                details=details,
            ),
            (1, 0),
        )
        self.assertEqual(details, {"roundedCasters": 1})
        self.assertIn("示意", vehicle_assembly.changes(details))
        crown = tire.rollers[0].xyz - tire.center
        self.assertAlmostEqual(np.ptp(crown[:, 0]), tire.thickness)
        self.assertAlmostEqual(np.linalg.norm(crown[:, 1:], axis=1).max(), tire.radius)
        self.assertGreater(
            np.linalg.norm(np.vstack([q.xyz for q in tire.rollers])[:, 1:] - tire.center[1:], axis=1).min(),
            0.15 * tire.radius,
        )
        for u in np.linspace(0, np.pi * 2, 43):
            y = crown[:, 1:] @ [np.cos(u), np.sin(u)]
            self.assertLess(tire.radius + y.min(), 0.0011 * tire.radius)

    def test_never_replace_textured_or_separately_modelled_casters(self):
        for mode in ["texture", "hub", "colored"]:
            tire = self.caster()
            outer = tire.rollers[0]
            if mode == "texture":
                outer.arrays["TEXCOORD_0"] = np.zeros((len(outer.xyz), 2))
            if mode == "hub":
                tire.rollers.append(ring(0.22, 0.36, 0.014, 0.017))
            rgb = [0.62, 0.12, 0.02, 1] if mode == "colored" else [0.01, 0.01, 0.01, 1]
            details = {}
            drive_geometry.dress_rollers(
                [tire], [{"pbrMetallicRoughness": {"metallicFactor": 0.0, "baseColorFactor": rgb}}], details=details
            )
            self.assertIs(tire.rollers[0], outer)
            self.assertNotIn("roundedCasters", details)
