"""仅用参数化夹具验证轮内零件回收、轴承座和同色轮辋。"""

import unittest

import numpy as np

from owlagent_engine import drive_geometry as geo, drive_seats, wheel_islands
from owlagent_engine.vehicle_import import Part, Tire


def turn(center, profile, n=32):
    mesh = geo._Mesh()
    mesh.revolve("Hub", profile, n, center)
    data, faces, _ = next(mesh.parts([]))
    return Part("unit", data, faces, 0, "grey")


def setup(side=1):
    c = np.array([3.0 * side, 1.0, 0.0])
    outer = turn(c, [(0.0, 0.18), (0.0, 0.65), (-side * 0.265, 0.8), (-side * 0.265, 1.0), (side * 0.265, 1.0)])
    wheel = Tire(c, 1.0, 0.53, "unit", [outer], [])
    xy = np.array([[0.18, -0.48], [0.18, 0.48], [0.72, 0.48], [0.72, -0.48]])
    plane = c + np.column_stack((-side * xy[:, 0], np.full(4, 0.985), xy[:, 1]))
    body = [Part("unit", {"POSITION": plane}, np.array([[0, 1, 2], [0, 2, 3]]), 1, "Frame")]
    for angle in np.arange(8) * np.pi / 4:
        base = c + np.array([0, 0.59 * np.cos(angle), 0.59 * np.sin(angle)])
        body.append(turn(base, [(-side * 0.265, 0.046), (-side * 0.53, 0.046)], 12))
    return wheel, body


class SeatTests(unittest.TestCase):
    def test_both_sides_keep_original_studs_at_measured_positions(self):
        for sign in (-1, 1):
            with self.subTest(side=sign):
                tire, body = setup(sign)
                original = [part.xyz.copy() for part in body[1:]]
                self.assertTrue(drive_seats.fit(body, tire, []))
                self.assertEqual(len(tire.rollers), 1)
                for pin, original_xyz in zip(tire.carrier, original):
                    np.testing.assert_array_equal(pin.xyz, original_xyz)
                self.assertEqual(sum(p.label == "Sliding mount" for p in body), 2)
                self.assertEqual(sum(p.label == "Sliding mount" for p in tire.carrier), 2)
                self.assertFalse(drive_seats.fit(body, tire, []))

    def test_insufficient_evidence_or_existing_motor_leaves_assembly_intact(self):
        for problem in ("missing", "off_circle", "no_plate", "existing", "caster", "outside", "shaft", "duplicate"):
            with self.subTest(problem=problem):
                tire, body = setup()
                if problem == "missing":
                    body.pop()
                if problem == "off_circle":
                    body[1].xyz[:, 1] += 0.035
                if problem == "no_plate":
                    body[0].xyz[:, 1] += 1
                if problem == "existing":
                    body.append(turn(tire.center, [(-0.5, 0.43), (-0.325, 0.43)]))
                if problem == "shaft":
                    body.append(turn(tire.center, [(-0.11, 0.1), (-0.09, 0.1)]))
                if problem == "duplicate":
                    body[0].xyz[:, 2] = np.maximum(body[0].xyz[:, 2], 0.0)
                    body[0].faces = np.vstack([body[0].faces, body[0].faces[:, ::-1]])
                if problem == "caster":
                    tire.trail = 0.14
                if problem == "outside":
                    body[0].xyz[:, 2] += 1.2
                before = list(map(id, body))
                materials = []
                self.assertFalse(drive_seats.fit(body, tire, materials))
                self.assertEqual(
                    (list(map(id, body)), len(tire.rollers), tire.carrier, materials), (before, 1, [], [])
                )

    def test_profile_recognizes_short_bolts_in_original_bore(self):
        t, body = setup()
        for p in body[1:]:
            p.xyz[:, 0] = t.center[0] - np.where(p.xyz[:, 0] > 2.6, 0.225, 0.303)
        t.rollers.append(turn(t.center, [(-0.255, 0.59), (-0.28, 0.6)]))
        self.assertFalse(drive_seats.fit(body, t, []))
        self.assertEqual((len(t.rollers), len(t.carrier), len(body)), (10, 0, 1))

    def test_paint_layer_can_share_real_vertices_but_not_move_the_chassis(self):
        tire, body = setup()
        cover = turn(tire.center, [(0.0, 0.18), (0.04, 0.34)])
        fixed = turn(tire.center + np.array([0.9, 0.7, 0.0]), [(0.0, 0.18), (0.04, 0.34)])
        attrs = {key: np.vstack([v, fixed.arrays[key]]) for key, v in cover.arrays.items()}
        attrs["TEXCOORD_0"] = attrs["POSITION"][:, :2].copy()
        faces = np.vstack([cover.faces, fixed.faces + len(cover.xyz)])
        body = [Part("unit", attrs, faces, 1, "深灰")]
        self.assertEqual(wheel_islands.reclaim_hubs(body, [tire], 10.0), 1)
        self.assertEqual(len(body[0].faces) + len(tire.rollers[-1].faces), len(faces))
        for key in cover.arrays:
            np.testing.assert_allclose(body[0].arrays[key], fixed.arrays[key])
            np.testing.assert_allclose(tire.rollers[-1].arrays[key], cover.arrays[key])
        np.testing.assert_array_equal(tire.rollers[-1].arrays["TEXCOORD_0"], cover.xyz[:, :2])

    def test_nearby_surfaces_brake_and_single_shared_point_stay_fixed(self):
        tire, body = setup()
        guard = turn(tire.center, [(0.0, 0.18), (0.04, 0.34)])
        guard.mat_name = "制动钳"
        loose = turn(tire.center, [(0.0, 0.21), (0.04, 0.34)])
        loose.xyz[0] = tire.rollers[0].xyz[0]
        self.assertEqual(wheel_islands.reclaim_hubs([guard, loose], [tire], 10.0), 0)
        self.assertEqual(len(tire.rollers), 1)

    def test_complete_ring_with_split_normals_keeps_all_faces(self):
        tire, _ = setup()
        a = turn(tire.center, [(0.0, 0.24), (-0.265, 0.8)])
        b = turn(tire.center, [(-0.265, 0.8), (-0.265, 1.0), (0.265, 1.0)])
        # 分色边界上坐标相同但原始索引各自独立。
        arrays = {k: np.vstack([v, b.arrays[k]]) for k, v in a.arrays.items()}
        faces = np.vstack([a.faces, b.faces + len(a.xyz)])
        tire.rollers = [Part("unit", arrays, faces, 0, "grey")]
        geo._grey_rim(tire, 3)
        self.assertEqual([(q.material, len(q.faces)) for q in tire.rollers], [(0, len(b.faces)), (3, len(a.faces))])

    def test_untextured_grey_is_preserved_and_authored_material_is_untouched(self):
        for textured in (False, True):
            tire, _ = setup()
            for i in range(3):
                tire.rollers.append(turn(tire.center, [(0.0, 0.11), (0.04, 0.16)]))
            rgb = [0.45, 0.46, 0.49, 1.0]
            pbr = {"baseColorFactor": list(rgb), "roughnessFactor": 0.41, "metallicFactor": 0.0}
            if textured:
                pbr["baseColorTexture"] = {"index": 0}
            mats = [
                {
                    "name": "grey",
                    "pbrMetallicRoughness": pbr,
                    "extensions": {"KHR_materials_clearcoat": {"clearcoatFactor": 0.15}},
                }
            ]
            geo.dress_rollers([tire], mats)
            if textured:
                self.assertEqual((len(mats), len(tire.rollers)), (1, 4))
            else:
                surface = mats[tire.rollers[0].material]
                self.assertEqual(surface["pbrMetallicRoughness"]["baseColorFactor"], rgb)
                self.assertNotIn("KHR_materials_clearcoat", surface.get("extensions", {}))
                self.assertIn("KHR_materials_clearcoat", mats[0]["extensions"])
                self.assertEqual(pbr["roughnessFactor"], 0.41)
