"""车辆分件装配回归。全部几何现场生成，避免测试依赖业务原件或本机 Blender。"""
import unittest

import numpy as np

from owlagent_engine import drive_geometry, vehicle_assembly, vehicle_import as source, wheel_islands, wheel_wells


def ring(x, z, radius=.025, width=.014, *, count=24, angles=None):
    a = np.linspace(0., np.pi * 2., count, endpoint=False) if angles is None else angles
    # 两圈顶点共用同一个圆心，轴向为 X。
    v = np.array([(x + s * width / 2, radius * (1 + np.cos(t)), z + radius * np.sin(t))
                  for s in (-1, 1) for t in a], dtype=np.float32)
    n = len(a)
    f = np.array([[i, (i + 1) % n, i + n] for i in range(n)] +
                 [[(i + 1) % n, (i + 1) % n + n, i + n] for i in range(n)])
    return source.Part("body", {"POSITION": v}, f, 0, "橡胶")


def plate():
    xyz = np.array([[-.35,.012,-.44], [.35,.012,-.44], [.35,.012,.44], [-.35,.012,.44]])
    return source.Part("body", {"POSITION": xyz}, np.array([[0,1,2],[2,3,0]]), 0, "钢板")


class OriginalGeometry(unittest.TestCase):
    def test_dolly_uses_one_smooth_move_with_all_four_view_planes_inside(self):
        from owlagent_engine.vehicle_scene import _dolly

        u = np.linspace(0., 1., 109)
        # 细长货叉从画幅左侧转向中央。轮辋的边界每帧微振，不能转变为镜头抽动。
        ripple = .02 * (-1.)**np.arange(len(u))
        planes = np.column_stack([2.4 + u + ripple, 5.1 - 2*u, 2.8 + .1*u, 2.9 - .1*u])
        offsets,distance = _dolly(planes)
        required = np.maximum(planes[:,::2]-offsets,planes[:,1::2]+offsets)
        self.assertTrue(np.all(required<=distance[:,None]+1.e-7))
        self.assertTrue(np.all(np.diff(distance)<=0))
        self.assertLess(np.abs(np.diff(offsets[:,0],n=2)).max(),.005)
        self.assertLess(distance.max(),planes.max()*.9)
        # 反向拍摄仍须安全。推拉保持单调，不能中途突然变焦。
        _,back = _dolly(planes[::-1])
        self.assertTrue(np.all(np.diff(back)>=0))

    def test_only_shared_untextured_body_paint_gets_a_rubber_tread(self):
        def wheel():
            t = ring(0.,-.55,.1,.065)
            rim = ring(0.,-.55,.064,.035)
            support = ring(.061,-.55,.05,.04)
            return source.Tire(np.array([0.,.1,-.55]),.1,.065,"fork",[t,rim],[support],kingpin=0.)

        paint = {"name":"白色外壳","pbrMetallicRoughness":{"baseColorFactor":[.84,.85,.86,1],"metallicFactor":0}}
        for variant in ("independent","texture","white tire","UV","colored","separate hub"):
            t = wheel()
            mat = dict(paint)
            shared = {0}
            if variant=="independent":
                shared = {1}
            elif variant=="texture":
                mat["normalTexture"] = {"index":0}
            elif variant=="white tire":
                mat["name"] = "白色防静电轮胎"
            elif variant=="UV":
                t.rollers[0].arrays["TEXCOORD_0"] = np.zeros((48,2))
            elif variant=="colored":
                mat["pbrMetallicRoughness"] = dict(mat["pbrMetallicRoughness"],baseColorFactor=[.2,.45,.85,1])
            else:
                t.rollers[1].material = 1
            with self.subTest(variant):
                self.assertFalse(drive_geometry.dress_drive(t,[mat],shared))
                self.assertEqual(t.rollers[0].material,0)
        t = wheel()
        materials = [paint]
        self.assertTrue(drive_geometry.dress_drive(t,materials,{0}))
        self.assertEqual(materials[t.rollers[0].material]["name"],"Drive / Tire")
        self.assertNotEqual(t.carrier[0].material,t.rollers[0].material)
        self.assertEqual(paint["pbrMetallicRoughness"]["baseColorFactor"],[.84,.85,.86,1])

    def test_concentric_steering_bearing_separates_gearbox_hub_and_guard(self):
        from owlagent_engine import steering_unit

        def tire():
            tread = ring(0.,-.7,.10,.07,count=60)
            hub = ring(0.,-.7,.06,.05)
            hub.xyz[:,1] += .04
            cover = ring(-.09,-.7,.05,.02)
            cover.xyz[:,1] += .05
            return source.Tire(np.array([0.,.1,-.7]),.1,.07,"body",[tread,hub,cover],[])

        def bearing(x,y):
            part = ring(x,-.7,.04,.005,count=40)
            a = part.xyz
            part.arrays["POSITION"] = np.column_stack([x+a[:,1]-.04,y+a[:,0]-x,a[:,2]])
            return part

        case = ring(-.063,-.7,.062,.05,count=96)
        case.xyz[:,1] += .038
        case.arrays["POSITION"] = np.vstack([case.xyz,[[-.105,.03,-.78],[-.025,.23,-.62]]])
        support = [case,bearing(-.012,.22),bearing(-.012,.23)]
        frame = plate()
        guard = ring(.05,-.7,.045,.04)
        guard.xyz[:,1] += .055
        guard.mat_name = "固定护罩"
        for ambiguous in (support[1:],support+[case]):
            t = tire()
            steering_unit.attach([frame]+ambiguous,[t],1.90)
            self.assertIsNone(t.kingpin)
            self.assertEqual((len(t.rollers),len(t.carrier)),(3,0))
        t = tire()
        body = [frame,guard,*support]
        cover = t.rollers[2]
        steering_unit.attach(body,[t],1.90)
        self.assertEqual(len(t.rollers),2)
        self.assertTrue(any(p is cover for p in t.carrier))
        self.assertTrue(any(p is case for p in t.carrier))
        self.assertTrue(any(p is guard for p in body))
        self.assertAlmostEqual(vehicle_assembly._pair_center(t,[t],"rear"),-.012,places=6)
        self.assertEqual(steering_unit._bearing([bearing(-.012,.22),bearing(.012,.23)],t),0.)

    def test_steering_recess_only_opens_the_local_bottom_of_a_solid_partition(self):
        tread = ring(0.,-.7,.10,.07,count=60)
        carrier = ring(-.06,-.7,.06,.04)
        carrier.xyz[:,1] += .045
        t = source.Tire(np.array([0.,.10,-.70]),.1,.07,"body",[tread],[carrier],kingpin=-.009)
        # 原车的护板有一个跨过整个轮位的底面和一个直立的隔板。
        points = np.array([[x,y,z] for x in (-.4,.4) for y,z in
                           [(.044,-.76),(.044,-.61),(.85,-.61)]])
        wall = source.Part("body",{"POSITION":points.copy(),"TEXCOORD_0":points[:,:2].copy()},
                           np.array([[0,1,3],[1,4,3],[1,2,4],[2,5,4]]),0,"钢")
        original = wall.faces.copy()
        self.assertIsNone(wheel_wells._seat([wall],t,(.82,1.3,1.51)))
        np.testing.assert_array_equal(wall.faces,original)
        center,half,lip,top,_ = wheel_wells._seat([wall],t,(.82,1.3,2.0))
        self.assertAlmostEqual(center[0],-.009)
        self.assertAlmostEqual(lip,.044)
        self.assertGreater(top,.20)
        v = wall.xyz[wall.faces]
        self.assertTrue((v[:,:,1]>.8).any())
        self.assertFalse(((v[:,:,1].min(1)<top-1.e-7)&(v[:,:,0].min(1)<-.01)&
                          (v[:,:,0].max(1)>.01)).any())
        np.testing.assert_allclose(wall.arrays["TEXCOORD_0"],wall.xyz[:,:2])
        self.assertGreater(half[0],.1)

    def test_closed_fork_linkage_moves_only_after_both_sides_are_confirmed(self):
        from owlagent_engine import fork_linkage

        def slab(center, size):
            point = np.array(center) + np.array(size) * .5 * np.array(
                [[-1,-1,-1],[-1,1,-1],[1,1,1],[1,-1,1]])
            return source.Part("base", {"POSITION":point}, plate().faces, 0, "钢")

        def plate_with_hole(x, y, z, size):
            part = slab([x,y,z],size)
            hole = ring(x,.4505,radius=.008,width=size[0],count=48)
            hole.xyz[:,1] += .035
            part.arrays["POSITION"] = np.vstack([part.xyz, hole.xyz])
            return part

        pieces,parts = [],[]
        for x in (-.225,.225):
            for z in (.511,.575):
                t = ring(x,z,.0295,.065,count=64)
                t.xyz[:,1] += .025
                pieces.append(t)
            parts.extend([plate_with_hole(x,.0816,.1914,[.15,.105,1.352]),
                          plate_with_hole(x,.0537,.4898,[.112,.046,.139]),
                          slab([x,.0541,.0414],[.045,.041,.811])])
            for sign in (-1,1):
                pieces.append(slab([x+sign*.0335,.0545,.543],[0,.025,.094]))
                parts.append(slab([x+sign*.0385,.0545,.543],[.01,.025,.094]))

        v = np.vstack([p.xyz for p in pieces])
        offsets = np.cumsum([0]+[len(p.xyz) for p in pieces])
        f = np.vstack([p.faces+k for k,p in zip(offsets,pieces)])
        group = source.Part("base",{"POSITION":v},f,0,"黄色滚轮")
        original = [p.xyz.copy() for p in parts]
        for invalid in (parts[:-1],parts[:-2]+[parts[-2]]*2,parts[:6]+parts[7:]):
            self.assertIsNone(fork_linkage.lower(group,invalid,1.7459))
        for p,previous in zip(parts,original):
            np.testing.assert_array_equal(p.xyz,previous)
        wheels,hardware = fork_linkage.lower(group,parts,1.7459)
        self.assertEqual((len(wheels),len(hardware)),(4,4))
        for wheel in wheels:
            self.assertAlmostEqual(wheel.center[1],wheel.radius,places=6)
            self.assertAlmostEqual(wheel.rollers[0].xyz[:,1].min(),0.,places=6)
        np.testing.assert_array_equal(parts[0].xyz,original[0])
        self.assertGreater(np.linalg.norm(parts[1].xyz-original[1]),.01)
        self.assertAlmostEqual(parts[-1].xyz[:,1].mean(),.0295,places=6)
        self.assertIn("摆臂",vehicle_assembly.changes({"rollersLowered":True}))

    def test_high_mast_twins_need_all_four_pivots_and_two_coaxial_rings_each(self):
        groups = [ring(side * .18 + leaf * .017, end * .29)
                  for side in (-1,1) for end in (-1,1) for leaf in (-1,1)]
        before = [p.xyz.copy() for p in groups]
        tires,remainder = wheel_islands._small_twins([*groups, plate()], 1.2)
        self.assertEqual(len(tires), 8)
        self.assertEqual(len(remainder), 1)
        for t in tires:
            self.assertAlmostEqual(abs(vehicle_assembly._pair_center(t, tires, "differential")), .18, places=5)
        for src,ref in zip(groups,before):
            np.testing.assert_array_equal(src.xyz, ref)
        for invalid in [groups[:-1], groups+[groups[0]], [ring(.1,.1), *groups[1:]]]:
            self.assertEqual(wheel_islands._small_twins(invalid, 1.2)[0], [])
        groups[0].label = "支腿"
        self.assertEqual(wheel_islands._small_twins(groups, 1.2)[0], [])

    def test_offset_yoke_includes_axle_even_when_its_outer_corners_pass_two_radii(self):
        radius = .038
        tires = [ring(x,-.044,radius,.024) for x in (-.014,.014)]
        # 轮叉长边斜跨轮心和上支座。外角距主销约为 2.3 倍半径。
        def part(points):
            return source.Part("body", {"POSITION": np.asarray(points, dtype=np.float32)},
                               np.empty((0,3), dtype=int), 0, "黑色")
        sleeve = part([(s*.042,y,z) for s in (-1,1)
                       for y,z in ((.038,-.044),(.023,-.077),(.108,.024),(.099,0.))])
        cap = part([(.025*np.cos(t), .093, .025*np.sin(t)) for t in np.linspace(0,2*np.pi,25)])
        rims = [ring(x,-.044,.025,.024) for x in (-.014,.014)]
        for rim in rims:
            rim.xyz[:,1] += .013
        pair = wheel_islands._pair(tires,[sleeve, cap, *rims],1.2,0)
        self.assertIsNotNone(pair)
        self.assertTrue(any(p is sleeve for p in pair[0].carrier))
        self.assertEqual([len(t.rollers) for t in pair],[2,2])
        self.assertAlmostEqual(pair[0].trail,.044,places=5)
        self.assertEqual(pair[0].trail,pair[1].trail)
        self.assertEqual(pair[0].radius,pair[1].radius)
        wrong = part(sleeve.xyz+np.array([0.,0.,-.028]))
        pivot = np.array([0.,radius,0.])
        self.assertFalse(wheel_islands._joins_axle(wrong,pivot,pair[0].center,.028,radius))

    def test_inboard_motor_and_collars_steer_without_turning_with_the_rim(self):
        for sign in (-1,1):
            def cylinder(x, radius, width):
                part = ring(sign*x,0.,radius,width)
                part.xyz[:,1] += .075-radius
                return part
            tire = source.Tire(np.array([sign*.40,.075,0]),.075,.042,"body",[],[])
            tread = cylinder(.40,.075,.042)
            case = cylinder(.349,.034,.072)
            collar = cylinder(.377,.028,.003)
            rim = cylinder(.412,.056,.003)
            for part in (tread,collar,rim):
                self.assertTrue(source._attach(part,[tire]))
            source._separate_motor(tire)
            self.assertFalse(tire.carrier)
            self.assertTrue(source._attach(case,[tire]))
            source._separate_motor(tire)
            self.assertEqual(list(map(id,tire.carrier)),[id(collar),id(case)])
            self.assertEqual(list(map(id,tire.rollers)),[id(tread),id(rim)])

    def test_rotating_envelope_must_match_both_complete_twin_casters(self):
        shells,casters = [],[]
        for u in (-.2,.2):
            label = str(u)
            for offset in (-.012,.012):
                tread = ring(u+offset,-.02)
                tread.label = label
                t = source.Tire(np.array([u+offset,.025,-.02]),.025,.014,label,[tread],[],trail=.02)
                if offset > 0:
                    t.carrier.append(plate())
                casters.append(t)
            outer = np.hypot(.012+.007, .025+.02)
            xyz = np.array([(u+r*np.cos(a), y, r*np.sin(a))
                            for r,y in ((.02,0.),(outer,.025),(.01,.058))
                            for a in np.linspace(0., 2*np.pi, 48,endpoint=False)])
            shells.append(source.Part(label, {"POSITION":xyz},np.empty((0,3),dtype=int),0,"橡胶"))
        match = wheel_islands._sweep_shells
        self.assertTrue(match(shells,casters,"differential"))
        self.assertFalse(match(shells,casters,"front"))
        self.assertFalse(match([shells[0]]*2,casters,"differential"))
        shells[1].xyz[:12,1] = .016
        self.assertFalse(match(shells,casters,"differential"))

    def test_single_primitive_with_three_disconnected_wheels_keeps_its_real_axles(self):
        from owlagent_engine import vehicle_film, wheel_rig

        shell = plate()
        shell.xyz[:,1] = .148
        parts = [shell, ring(-.24,.28,.06,.04), ring(.24,.28,.06,.04), ring(0.,-.26,.07,.044)]
        offsets = np.cumsum([0]+[len(p.xyz) for p in parts])
        indices = np.concatenate([p.faces+i for i,p in zip(offsets[:-1],parts)])
        pos = np.concatenate([p.xyz for p in parts])
        model = wheel_rig._GLB({}, b"")
        mesh = model.mesh("Cart", [({"POSITION":pos}, indices, None)])
        model.node("Frame01",mesh=mesh)
        original = model.export()
        blob,n = vehicle_film.prepare(original,None,None,{"drive_path":"left"})
        self.assertEqual(n,3)
        doc,_ = wheel_rig._unpack(blob)
        self.assertEqual(doc["nodes"][0]["extras"]["steering"],"rear")
        self.assertEqual(model.export(), original)
        with self.assertRaises(ValueError):
            vehicle_film.prepare(original,4,None)

    def test_partial_fork_roller_needs_four_matching_arcs(self):
        arcs = np.linspace(np.pi*.28, np.pi*1.72, 48)
        parts = [ring(x,z,.037,.055,angles=arcs) for x in (-.23,.23) for z in (.36,.48)]
        height = float(np.ptp(parts[0].xyz[:,1]))
        fit = source._fit_rollers(parts, 1.5, height, 4)
        self.assertIsNotNone(fit)
        self.assertEqual(len(fit),4)
        for tire in fit:
            self.assertAlmostEqual(tire.radius, .037, places=6)
            self.assertEqual(tire.roller_material,4)
        self.assertIsNone(source._fit_rollers(parts[:-1], 1.5, height, 4))
        parts[-1].xyz[:,0] += .02
        self.assertIsNone(source._fit_rollers(parts, 1.5, height, 4))

    def test_untextured_crown_is_concentric_and_does_not_change_nominal_size(self):
        material = {"pbrMetallicRoughness":{"baseColorFactor":[.03,.025,.02,1.],"metallicFactor":0.},
                    "extensions":{"KHR_materials_specular":{"specularFactor":.5}}}
        p = ring(.2, .35, .1, .06, count=16)
        t = source._tire(p, 1.25)
        center = t.center.copy()
        self.assertEqual(drive_geometry.dress_rollers([t],[material]), (1,0))
        np.testing.assert_array_equal(t.center, center)
        xyz = np.vstack([q.xyz for q in t.rollers])
        self.assertAlmostEqual(float(np.ptp(xyz[:,0])), .06, places=6)
        angles = np.linspace(0,2*np.pi,720,endpoint=False)
        reach = ((xyz[:,1:]-center[1:]) @ np.stack([np.cos(angles),np.sin(angles)])).max(0)
        self.assertLess(np.abs(reach-t.radius).max(), .00004)
        # 带 UV 或指定高光贴图的原胎不覆盖。
        for texture in (False, True):
            p = ring(.2,.35,.1,.06)
            if texture:
                material["extensions"]["KHR_materials_specular"]["specularTexture"] = {"index":0}
            else:
                p.arrays["TEXCOORD_0"] = np.zeros((len(p.xyz),2))
            t = source._tire(p, 1.25)
            old = p.xyz.copy()
            self.assertEqual(drive_geometry.dress_rollers([t],[material]), (0,0))
            np.testing.assert_array_equal(p.xyz,old)

    def test_service_cover_preserves_clearance_and_rejects_an_open_or_textured_base(self):
        p = plate()
        mesh = drive_geometry._Mesh()
        dims = (.7,.16,1.)
        self.assertTrue(wheel_wells.service_cover(mesh,[p],[],dims))
        points = np.vstack([data["POSITION"] for data,_,_ in mesh.parts([])])
        self.assertGreater(points[:,1].min(), .012-.0065*dims[0])
        self.assertTrue(np.isfinite(points).all())
        for issue in ("uv","hole","wheel","low"):
            p = plate()
            mesh = drive_geometry._Mesh()
            tires = []
            if issue == "hole":
                wheel_wells._punch(p, np.array([0,1]), wheel_wells._outline((.09,.09), np.array([.012,.012]), .003))
            if issue == "uv":
                p.arrays["TEXCOORD_0"] = np.zeros((4,2))
            if issue == "wheel":
                tires = [source._tire(ring(.12,.1),1.)]
            if issue == "low":
                p.xyz[:,1] = .002
            with self.subTest(issue):
                self.assertFalse(wheel_wells.service_cover(mesh,[p],tires,dims))
                self.assertFalse(mesh.groups)

    def test_cutout_interpolates_uv_and_leaves_the_rest_of_the_sheet_intact(self):
        p = plate()
        p.arrays["NORMAL"] = np.tile([0., -1., 0.],(4,1))
        p.arrays["TEXCOORD_0"] = p.xyz[:,::2] * .4 + .5
        half = np.array([.11,.16])
        hole = wheel_wells._outline(np.zeros(2),half,.02)
        wheel_wells._punch(p,np.array([0,1]),hole)
        np.testing.assert_allclose(p.arrays["TEXCOORD_0"],p.xyz[:,::2]*.4+.5,atol=1.e-6)
        tri = p.xyz[p.faces]
        total = np.linalg.norm(np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0]),axis=1).sum()*.5
        self.assertAlmostEqual(total,.7*.88-4*half.prod()+.02**2*2,places=5)
        self.assertAlmostEqual(wheel_wells._covered_area(tri[:,:,::2],half*.85),0.,places=7)
