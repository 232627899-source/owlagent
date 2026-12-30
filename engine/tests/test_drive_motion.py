"""机械装配、重拍与本地渲染守护。全部使用内存生成的网格，不需要显卡。"""
import io
import math
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from owlagent_engine import drive_motion, vehicle_assembly, vehicle_film, wheel_rig, wheel_islands
from tests.test_media_finishing import _carrier


def _animation(blob):
    doc, payload = wheel_rig._unpack(blob)
    animation = doc["animations"][0]
    samples = {}
    for channel in animation["channels"]:
        target = channel["target"]
        sampler = animation["samplers"][channel["sampler"]]
        values = wheel_rig._array(doc, payload, sampler["output"])
        samples[target["node"], target["path"]] = values.astype(float)
    times = wheel_rig._array(doc, payload, sampler["input"]).ravel()
    return doc["nodes"], times, samples


class VehicleMotion(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.blobs = {n: wheel_rig.rebuild(_carrier(n//2), n) for n in (4, 6)}

    def test_shaft_tracks_both_joints_at_full_lock(self):
        # 由导出的四元数和缩放恢复半轴两端坐标，不复用解算器。
        for count, source in self.blobs.items():
            with self.subTest(count=count):
                blob, n = vehicle_film.prepare(source, count, None, {
                    "drive_path": "left", "steering_degrees": 32, "travel_lengths": 1.0,
                }, 2)
                self.assertEqual(n, count)
                nodes, times, samples = _animation(blob)
                self.assertEqual(times[-1], 2.)
                offset = nodes[0]["extras"]["jointOffset"]

                def direction(i):
                    q = samples[i, "rotation"]
                    return np.column_stack([1.-2.*q[:, 1]**2, np.zeros(len(q)), -2.*q[:, 1]*q[:, 3]])

                steering = {}
                for i, j, spec in vehicle_assembly.mounts(nodes):
                    name = nodes[i]["name"][6:]
                    self.assertEqual(nodes[i+5]["name"], "Shaft_"+name)
                    sign = math.copysign(1., spec["x"])
                    target = nodes[i]["translation"] - sign*offset*direction(i)
                    reach = direction(i+5)*samples[i+5, "scale"][:, :1]*spec["radius"]
                    np.testing.assert_allclose(nodes[i+5]["translation"]+reach, target, atol=1e-6)
                    steering[name] = math.degrees(math.asin(-direction(i)[len(times)//2, 2]))
                    self.assertGreater(np.ptp(samples[i+4, "scale"][:, 1]), .001)
                    self.assertGreater(np.ptp(samples[j, "rotation"][:, 0]), .3)
                # 两轴车达到限位，短轴距三轴车还受整车最小转弯半径限制。
                self.assertTrue(20. < steering["FL"] <= 32.001)
                self.assertTrue(0 < steering["FR"] < steering["FL"])
                if count == 4:
                    self.assertAlmostEqual(steering["FL"], 32., places=3)
                    self.assertAlmostEqual(steering["RL"], 0.)
                else:
                    self.assertAlmostEqual(steering["RL"], -steering["FL"])
                    self.assertAlmostEqual(steering["MR"], 0.)

    def test_pair_tandem_only_on_one_fork_not_on_neighbouring_axles(self):
        from owlagent_engine.vehicle_scene import _paired_wheels

        def axle(x, y, pin=None, radius=1.0):
            p = (x, y, radius)
            return pin or p, p, radius, (1, 0, 0)

        twinned = [axle(x, 0, (0, -0.5, 1)) for x in (-0.55, 0.55)]
        tandem = [axle(6, 0), axle(6, 2.7)]
        self.assertEqual(_paired_wheels(twinned + tandem), {0: 1, 1: 0, 2: 3, 3: 2})
        self.assertEqual(_paired_wheels([*tandem, axle(6, 5.4)]), {})
        self.assertEqual(_paired_wheels([axle(0, 0), axle(2.5, 0)]), {})
        self.assertEqual(_paired_wheels([axle(0, 0), axle(0, 2.5, radius=0.82)]), {})

    def test_fixed_lens_keeps_both_edges_safe_across_frames_without_moving_the_camera(self):
        from owlagent_engine.vehicle_scene import _pair_lens

        frames = np.array([[[-1, -1, 0], [3, 1, 0]], [[-1, 0.5, 0.2], [2, -1, 1]], [[-1, -1, 0], [1, 2, 0.2]]])
        z = 5 * (1 + 0.017 * np.cos(np.linspace(0, math.pi, len(frames))))[:, None] - frames[:, :, 2]
        for tan in ((0.34, 0.19), (0.19, 0.34), (0.34, 0.34)):
            zoom, dx, dy = _pair_lens(frames, 5, *tan)
            self.assertGreaterEqual(zoom, 1.0)
            normalized = (frames[:, :, :2] / z[:, :, None] - [dx, dy]) / (np.array(tan) * zoom)
            self.assertLess(np.max(abs(normalized)), 0.781)
        self.assertEqual(_pair_lens(frames, 32, 0.19, 0.34), (1.0, 0.0, 0.0))

    def test_following_the_wheel_keeps_the_ground_unless_the_fork_blocks_it(self):
        from owlagent_engine.vehicle_scene import _view_index

        blocked = [0] * 7
        clean = [9] * 7
        partial = [6, 6, 5, 5, 4, 3, 3]
        self.assertEqual(_view_index([clean, partial, partial, [10] * 7]), 0)
        self.assertEqual(_view_index([partial, clean, partial, [10] * 7]), 1)
        self.assertEqual(_view_index([partial, partial, partial, clean]), 3)
        # 只挡住一帧的高分机位也不能挤掉一直可见的备选视角。
        self.assertEqual(_view_index([[10] * 6 + [0], blocked, blocked, [3] * 7]), 3)
        self.assertIsNone(_view_index([blocked] * 8))

    def test_wheel_number_uses_fixed_glb_ids_even_when_two_casters_swap_positions(self):
        from owlagent_engine import vehicle_scene

        for ids in (("01", "02", "03", "04", "10", "11"), ("FL","FR","ML","MR","RL","RR")):
            names = ["Wheel_" + key for key in ids]
            objects = [SimpleNamespace(name=name) for name in reversed(names + ["Rotor_01", "Original housing"])]
            self.assertEqual([o.name for o in vehicle_scene._wheel_nodes(objects)], names)

    def test_struts_connect_to_both_supports_at_every_exported_sample(self):
        def rotate(q, points):
            v = q[:, :3]
            return points + 2 * np.cross(v, np.cross(v, points) + q[:, 3:] * points)

        for n, blob in self.blobs.items():
            for ride in ("auto", "firm", "off"):
                with self.subTest(wheels=n, suspension=ride):
                    path = dict(drive_path="s_curve", suspension=ride, steering_degrees=32, travel_lengths=1.)
                    moved, _ = vehicle_film.prepare(blob, n, None, path, 2.5)
                    nodes, _, tracks = _animation(moved)
                    self.assertIs(nodes[0]["extras"]["articulatedStruts"], True)
                    for i, _, spec in vehicle_assembly.mounts(nodes):
                        anchor = np.array(nodes[i+4]["translation"])
                        axis = np.array([0., .9 * spec["radius"], 0.])
                        top = rotate(tracks[1, "rotation"], anchor + axis)
                        q = tracks[i+4, "rotation"]
                        stretch = tracks[i+4, "scale"]
                        np.testing.assert_allclose(np.linalg.norm(q, axis=1), 1., atol=1.e-6)
                        actual = anchor + rotate(q, axis * stretch)
                        np.testing.assert_allclose(actual, top, atol=1.e-7)
                        if ride == "off":
                            np.testing.assert_allclose(stretch, 1., atol=1.e-6)
                            np.testing.assert_allclose(q[:, :3], 0., atol=1.e-6)
                        else:
                            self.assertGreater(np.max(np.abs(q[:, :3])), 1.e-5)

    def test_reshoot_keeps_geometry_and_replaces_motion(self):
        blob = self.blobs[4]
        doc, payload = wheel_rig._unpack(blob)
        boundary = doc["nodes"][0]["extras"]["geometryBytes"]
        lengths = []
        for path, seconds in (("left", 2.375), ("right", 12.), ("straight", 5.)):
            blob, _ = vehicle_film.prepare(blob, 4, None, {"drive_path": path, "suspension": "off"}, seconds)
            nodes, times, samples = _animation(blob)
            d, binary = wheel_rig._unpack(blob)
            self.assertEqual(binary[:boundary], payload[:boundary])
            lengths.append(len(binary))
            self.assertEqual(len(d["animations"]), 1)
            self.assertAlmostEqual(times[-1], seconds)
            self.assertGreater(np.min(np.diff(times)), 0.)
            self.assertEqual(nodes[0]["extras"]["drivePath"], path)
            np.testing.assert_allclose(samples[1, "rotation"][:, :3], 0.)
            self.assertEqual(np.sign(samples[0, "translation"][-1, 0]), {"left":1, "right":-1, "straight":0}[path])
        self.assertEqual(len(set(lengths)), 1)
        with self.assertRaisesRegex(ValueError, "差速"):
            vehicle_film.prepare(blob, 4, None, {"steering":"differential", "drive_path":"right"})

    def test_track_integrals_for_differential_and_offset_casters(self):
        specs = [dict(radius=.08, x=x, z=0.) for x in (.24,-.24)]
        specs += [dict(radius=.04, x=.1+dx, pivot_x=.1, z=.25, trail=.02, initial=.88) for dx in (.018,-.018)]
        take = drive_motion.tracks((.7,.28,1.), specs, {"drive_path":"left"}, "differential", 0., .02)
        (yl,pl),(yr,pr),(s1,q1),(s2,q2) = take["wheels"]
        np.testing.assert_allclose(yl+yr, 0.)
        np.testing.assert_allclose((pr-pl)*.08, .48*take["yaw"], atol=1e-10)
        self.assertAlmostEqual(s1[0], .88)
        self.assertEqual(q1[0], 0.)
        self.assertEqual(q2[0], 0.)
        np.testing.assert_allclose(s1, s2)
        np.testing.assert_allclose((q2-q1)*.04, .036*(take["yaw"]+s1-.88), atol=1e-10)
        for _, phase in take["wheels"]:
            self.assertLess(np.abs(np.diff(phase)).max(), math.pi)

    def test_fork_recognition_without_names(self):
        def tire(x,z,r):
            return SimpleNamespace(center=(x,r,z),radius=r,label="mesh")
        wheels = [tire(0.,-.644,.115), tire(.269,-.699,.058), tire(-.269,-.699,.058)]
        wheels += [tire(x,z,.04) for x in (-.25,.25) for z in (.287,.377)]
        mode, anchor = wheel_islands._mode(wheels,1.76,False)
        self.assertEqual(mode,"rear")
        self.assertAlmostEqual(anchor,.332)
        self.assertEqual([t.label for t in wheels], ["mesh"]*3+["承载轮"]*4)
        all_four = [tire(x,z,.08) for x in (-.3,.3) for z in (-.35,.35)]
        self.assertEqual(wheel_islands._mode(all_four,1.,False), ("opposed",0.))

    def test_rejects_invalid_options_before_starting_a_render(self):
        for options in ({"steering_degrees": True}, {"travel_lengths": float("nan")},
                        {"steering": "guess"}, {"drive_path":"track"}, {"suspension":None}):
            with self.assertRaises(ValueError):
                drive_motion.options(options)
        for opts in ({"seconds": 1.999}, {"camera":"wheel","wheel_index":0},
                     {"camera":"wheel", "wheel_index":False}, {"camera":"low","wheel_index":1}):
            with self.assertRaises(ValueError):
                vehicle_film._layout({"output":"preview", **opts})

    def test_hidden_wheel_view_warns_or_stops_at_the_source(self):
        proc = Mock(stdout=io.StringIO("OWL_DEVICE CPU\nOWL_VIEW FROM_BELOW\nOWL_FRAME 1 .078\n"))
        proc.wait.return_value = 0
        notes = []
        with patch.object(vehicle_film.animation3d, "_stop") as stop:
            self.assertEqual(vehicle_film._progress_lines(proc,1,notes.append), (0,False,1))
            self.assertTrue(any("底部" in line for line in notes))
            proc.stdout = io.StringIO("OWL_DEVICE GPU\nOWL_VIEW BLOCKED\n")
            with self.assertRaisesRegex(ValueError, "遮挡"):
                vehicle_film._progress_lines(proc,1,None)
            self.assertEqual(stop.call_count,2)

    def test_bad_frame_rejected_and_process_reaped(self):
        for line in ("OWL_FRAME 2 .1", "OWL_FRAME 1 .049", "OWL_FRAME 1 nan"):
            proc = Mock(stdout=io.StringIO("OWL_DEVICE CPU\n"+line+"\n"))
            with patch.object(vehicle_film.animation3d, "_stop") as stop:
                with self.assertRaisesRegex(ValueError, "构图"):
                    vehicle_film._progress_lines(proc,2,None)
                stop.assert_called_once_with(proc)

    def test_stalled_renderer_sends_heartbeat_then_releases(self):
        release = threading.Event()

        class SilentStream(io.StringIO):
            def __iter__(self):
                release.wait(3)
                return iter(())

        process = Mock(stdout=SilentStream())
        notes = []
        with patch.object(vehicle_film.animation3d, "_stop", side_effect=lambda p:release.set()):
            with self.assertRaisesRegex(ValueError, "停在第 0 / 10 帧"):
                vehicle_film._progress_lines(process,10,notes.append,poll_interval=.01,idle_limit=.12)
        self.assertTrue(release.is_set())
        self.assertTrue(any("正在渲染第 1" in line for line in notes))
