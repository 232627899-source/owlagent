"""媒体交付使用真实文件校验，本组不调用外网生成接口。"""
import base64
import io
import json
import os
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

from owlagent_engine import (cli, media_budget, music_timing, screencut, tools,
                             video_framing, wheel_rig)
from owlagent_engine import mediatools, procutil, project_audio, videoqa
from owlagent_engine import tool_menu, vehicle_film


def _carrier(axles=2):
    # 上半车壳和各处触地轮廓放入同一静态网格。每边有多个截面点。
    faces, points = [], []
    wheels = [(x, .1, z) for x in (-.29, .29) for z in np.linspace(-.29, .29, axles)]
    for center in [(0, .275, 0), *wheels]:
        t = np.linspace(0, 2*np.pi, 96, endpoint=False)
        for i, direction in enumerate((-1, 1)):
            if center[0] == 0:
                ring = np.column_stack([.34*np.sin(t), .16*direction+0*t, .5*np.cos(t)])
            else:
                ring = np.column_stack([.04*direction+0*t, .10*np.cos(t), .10*np.sin(t)])
            points.append(ring + center)
            if i:
                a = (len(points)-2)*len(t)
                for j in range(len(t)):
                    u, v = a+j, a+(j+1)%len(t)
                    faces += [[u, v, u+len(t)], [u+len(t), v, v+len(t)]]
    data = wheel_rig._GLB({}, b"")
    data.node("Body", mesh=data.mesh("Vehicle", [({"POSITION": np.vstack(points)}, np.array(faces), None)]))
    return data.export()


def _file(raw, ext="glb"):
    return {"b64": base64.b64encode(raw).decode("ascii"), "ext": ext}


def _tone(duration=2):
    pcm = (np.sin(np.arange(48000*duration)*2*np.pi*440/48000)*24000).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, 48000, 0, "NONE", ""))
        wav.writeframes(pcm.tobytes())
    return _file(buf.getvalue(), "wav")


class Delivery(unittest.TestCase):
    def test_cloud_media_receipt_uses_the_filename_only(self):
        from owlagent_engine import convmirror

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp, OWLAGENT_PUBLIC_MODE="1"):
            event = {**_file(b"clip", "mp4"), "name": "机身展示", "mime": "video/mp4"}
            note = convmirror._mirror_output_docs_to_workspace({"video": event})
            self.assertIn("机身展示.mp4", note)
            self.assertNotIn(tmp, note)
            self.assertEqual(Path(event["saved_path"]).read_bytes(), b"clip")

    def test_glb_upload_receipt_recognizes_the_model(self):
        from owlagent_engine import attachops
        self.addCleanup(tools._UPLOADED_FILES.clear)
        self.addCleanup(tools._UPLOADED_PDFS.clear)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp):
            file = {"name": "车架.glb", "mime": "model/gltf-binary", "dataUrl":
                    "data:model/gltf-binary;base64," + base64.b64encode(_carrier()).decode()}
            messages = [{"role": "user", "files": [file]}]
            attachops.enrich_attachments_in_messages(messages)
            self.assertTrue((Path(tmp) / file["name"]).is_file())
            receipt, count = attachops.attachment_receipt_lines(messages)
            self.assertEqual(count, 1)
            self.assertIn("三维原件已就绪", receipt)
            self.assertNotIn(".docx", receipt)
            file.pop("dataUrl")
            self.assertEqual(attachops.attachment_receipt_lines(messages), (receipt, count))

    def test_existing_vehicle_local(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp), \
             patch.object(tools, "_ALLOW_FS_READ", True), patch("owlagent_engine.threed.create_3d_task") as create:
            raw = _carrier()
            f = Path(tmp)/"搬运车.glb"
            f.write_bytes(raw)
            answer = tools.TOOLS["rig_vehicle"]["execute"]({"source_path": f.name})
            self.assertIsInstance(answer, dict)
            self.assertEqual(raw, f.read_bytes())
            self.check_motion(answer["side"]["file"])
            create.assert_not_called()
            with patch.object(tools, "_ALLOW_FS_READ", False):
                self.assertIn("权限", mediatools.tool_rig_vehicle({"source_path": f.name}))

    def test_next_turn_can_reuse_glb_without_overwriting_the_source(self):
        from owlagent_engine import convmirror

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp), \
             patch.object(tools, "_ALLOW_FS_READ", True):
            path = Path(tmp)/"装配.glb"
            path.write_bytes(b"managed source")
            event = {**_file(_carrier(3)), "name": "装配"}
            note = convmirror._mirror_output_docs_to_workspace({"file": event})
            self.assertEqual(path.read_bytes(), b"managed source")
            self.assertIn("装配 (2).glb", note)
            names = {item["name"] for item in convmirror.list_conversation_files()}
            self.assertEqual(names, {"装配.glb", "装配 (2).glb"})
            text, side = tools.run_tool("rig_vehicle", {"source_path": "装配 (2).glb", "wheel_count": 4})
            self.assertIn("直行", text)
            self.check_motion(side["file"])
            self.assertIn("装配 (2)-车轮动画.glb", {item["name"] for item in convmirror.list_conversation_files()})
            self.assertEqual(path.read_bytes(), b"managed source")

    def test_wheel_count_respects_intended_conversion(self):
        self.assertEqual(wheel_rig.wheel_count({"prompt": "把六轮搬运车改成四轮"}), 4)
        self.assertIsNone(wheel_rig.wheel_count({"prompt": "四轮或六轮均可"}))
        self.assertTrue(wheel_rig.requested({"prompt": "搬运机器人，保留原车壳，轮胎独立转动"}))
        self.assertFalse(wheel_rig.requested({"prompt": "搬运车保留原结构，轮胎独立转动"}))

    def test_each_side_and_conversion_target(self):
        for text, count in (
            ("把六轮AGV改为四个独立旋转的轮胎", 4),
            ("AGV，左右各2轮，轮胎需独立旋转", 4),
            ("AGV六轮，每个车轮独立转动", 6),
            ("搬运机器人两侧各三个车轮，可独立转动", 6),
            ("做带4个独立驱动轮的搬运机器人", 4),
            ("AGV, convert six wheels to four independently rotating wheels", 4),
            ("A four-wheel AGV with independent wheels", 4),
            ("AMR with six rolling wheels", 6),
        ):
            with self.subTest(text=text):
                self.assertTrue(wheel_rig.requested({"prompt": text}))
                self.assertEqual(wheel_rig.wheel_count({"prompt": text}), count)
        self.assertEqual(wheel_rig.wheel_count({"prompt": "每侧2轮", "wheel_count": 6}), 6)
        for text in ("单侧各3轮的履带搬运车", "三轮AGV，车轮可独立转动", "静态六轮AGV，独立驱动轮", "六轮搬运车，不允许车轮转动"):
            self.assertFalse(wheel_rig.requested({"prompt": text}), text)

    def test_six_wheels_or_four_as_requested(self):
        source = _file(_carrier(3))
        for text, count, status in (("六轮搬运车", 6, "six"), ("搬运车", 6, "six"),
                                    ("四轮搬运车", 4, "converted"), ("4-wheel AGV", 4, "converted")):
            output = wheel_rig.finish(source, count=wheel_rig.wheel_count({"prompt": text}))
            self.assertEqual(output["wheelResult"], status, text)
            self.check_motion(output, count)
        result = wheel_rig.finish(_file(_carrier()), count=6)
        self.assertEqual(result["wheelResult"], "original")

    def test_disabled_local_tool_is_never_run(self):
        with patch.object(tools, "_ALLOW_FS_READ", True), patch.object(tools, "_DISABLED_TOOLS", {"rig_vehicle"}):
            self.assertEqual(tools.run_tool("rig_vehicle", {})[1], {"refused": True})
            self.assertNotIn("rig_vehicle", {f["name"] for f in tools.tool_specs_responses() if f.get("type") == "function"})

    def check_motion(self, file, count=4):
        data, bin_data = wheel_rig._unpack(base64.b64decode(file["b64"]))
        nodes = data["nodes"]
        wheels = [node for node in nodes if node["name"].startswith("Wheel_")]
        self.assertEqual(len(wheels), count)
        # 轮子的局部偏移位于各自转向架下，检查全车坐标，避免把同一轮复制多次。
        parents = {c: p for p in nodes for c in p.get("children", ())}
        centers = [np.add(w["translation"], parents[i]["translation"]) for i,w in enumerate(nodes)
                   if w["name"].startswith("Wheel_")]
        self.assertEqual(len({tuple(c) for c in centers}), count)
        self.assertTrue(all(abs(c[1]-w["extras"]["radius"])<1e-6 for c,w in zip(centers,wheels)))
        self.assertEqual(vehicle_film._inspect(base64.b64decode(file["b64"])), count)
        rotor = data["meshes"][nodes[wheels[0]["children"][0]]["mesh"]]
        radius = wheels[0]["extras"]["radius"]
        physical_r = 0
        for part in rotor["primitives"]:
            points = wheel_rig._array(data, bin_data, part["attributes"]["POSITION"])
            self.assertTrue(np.isfinite(points).all())
            self.assertLess(wheel_rig._array(data, bin_data, part["indices"]).max(), len(points))
            physical_r = max(physical_r, np.max(np.linalg.norm(points[:, 1:], axis=1)))
        self.assertAlmostEqual(physical_r, radius, places=5)
        anim = data["animations"][0]
        pivots = set()
        for channel in anim["channels"]:
            sample = anim["samplers"][channel["sampler"]]
            values = wheel_rig._array(data, bin_data, sample["output"])
            if channel["target"]["path"] == "translation":
                distance = values[:, 2]
                continue
            idx = channel["target"]["node"]
            if not nodes[idx]["name"].startswith("Wheel_"):
                continue  # 转向、车身和悬架各有独立轨道
            self.assertEqual(channel["target"]["path"], "rotation")
            pivots.add(idx)
            angle = np.unwrap(2*np.arctan2(values[:, 0], values[:, 3]))
            np.testing.assert_allclose(angle*radius, distance, atol=1e-5)
            self.assertLess(np.diff(angle).max(), np.pi)
        self.assertEqual(len(pivots), count)

    def test_two_delivery_paths(self):
        cfg = {"baseURL": "https://example.invalid", "model": "hy-3d-3.1"}
        args = {"prompt": "四轮仓库搬运机器人，车轮需要独立转动"}
        result = _file(_carrier())
        with patch.object(tools, "_THREED_GEN", cfg), patch("owlagent_engine.threed.generate_3d", return_value=result):
            self.check_motion(mediatools.tool_make_3d(args)["side"]["file"])
        with patch.object(tools, "_THREED_GEN", dict(cfg, asyncDeliver=True)), \
             patch("owlagent_engine.threed.create_3d_task", return_value={"taskId": "unit-test"}) as submit:
            event = mediatools.tool_make_3d(args)["side"]["pending3d"]
            self.assertIs(event["wheelRig"], True)
            self.assertNotIn("prompt", event)
            submit.assert_called_once()
        with patch("owlagent_engine.threed.poll_3d_task_once", return_value={"status": "succeeded", "file": result}), \
             patch.object(cli, "_emit") as emit, patch("sys.stdin", io.StringIO(json.dumps({**cfg, **event}))):
            cli.cmd_media_poll(None)
            self.check_motion(emit.call_args_list[0].args[0]["file"])

    def test_keep_other_structures(self):
        for text in ("三轮搬运机器人车轮独立转动", "履带搬运车底盘细节", "工位、桌椅", "四轮搬运车静态模型"):
            self.assertFalse(wheel_rig.requested({"prompt": text}))
        for file in (_file(b"broken"), _file(b"OBJ", "obj"), _file(wheel_rig.rebuild(_carrier()))):
            result = wheel_rig.finish(file)
            self.assertEqual(result["b64"], file["b64"])
            self.assertEqual(result["wheelResult"], "original")

    def test_avoid_bad_paid_calls(self):
        for name, func, model, args in (
            ("_MUSIC_GEN", "generate_music", "suno-v6", {"seconds": False}),
            ("_VIDEO_GEN", "generate_video", "MiniMax-Hailuo-2.3", {"framing": "invalid"}),
            ("_THREED_GEN", "generate_3d", "hy-3d-3.1", {"wheel_rig": True, "fileformat": "obj"}),
        ):
            kind = name.split("_")[1].lower()
            tool = "make_" + ("3d" if kind == "threed" else kind)
            with patch.object(tools, name, {"model": model}), patch("owlagent_engine." + kind + "." + func) as call:
                value = tools.TOOLS[tool]["execute"]({"prompt": "测试", **args})
                self.assertIsInstance(value, str)
                self.assertNotIn("失败", value)
                call.assert_not_called()

    def test_queue_full_skips_paid_submission(self):
        cfg = {"model": "hy-3d-3.1", "asyncDeliver": True, "queueFull": True}
        with patch.object(tools, "_THREED_GEN", cfg), patch("owlagent_engine.threed.create_3d_task") as submit:
            note = mediatools.tool_make_3d({"prompt": "四轮搬运机器人，车轮独立转动"})
            self.assertIn("未向服务商提交", note)
            submit.assert_not_called()

    def test_quick_vehicle_rehearsal_keeps_full_duration_confirmation_and_closeup(self):
        request = dict(output="video",quality="draft",seconds=4.5,camera="wheel",wheel_index=7)
        with patch.object(vehicle_film.animation3d, "_CONTEXT", {"enabled":True,"confirmBeforeRender":True}):
            self.assertEqual(vehicle_film._layout(request)[:4],(1,960,540,"draft"))
            for aspect,w,h in (("16:9",960,540),("9:16",540,960),("1:1",540,540)):
                dims = vehicle_film._layout(dict(request,aspect=aspect,confirm_render=True))
                self.assertEqual(dims,(108,w,h,"draft","factory","wheel",7))
            self.assertEqual(vehicle_film._layout(dict(output="video",confirm_render=True))[:4],(96,1280,720,"standard"))
            with self.assertRaises(ValueError):
                vehicle_film._layout(dict(request,quality="unknown"))
        self.assertIn("draft", tools.TOOLS["rig_vehicle"]["parameters"]["properties"]["quality"]["enum"])

    def test_local_render_tracks_and_preferences(self):
        both = {"enabled": True, "confirmBeforeRender": True}
        request = {"quality": "fine", "output": "video", "aspect": "9:16", "seconds": 2.25}
        with patch.object(vehicle_film.animation3d, "_CONTEXT", both):
            self.assertEqual(vehicle_film._layout(request)[:3], (1, 540, 960))
            self.assertEqual(vehicle_film._layout(dict(request, confirm_render=True))[:3], (54, 1080, 1920))
        for change in ({"seconds": float("nan")}, {"aspect": "wide"}, {"camera": "aerial"}):
            with self.assertRaises(ValueError):
                vehicle_film._layout({**request, **change})
        rigged, count = vehicle_film.prepare(_carrier(), 4, None)
        self.assertEqual(count, 4)
        self.assertEqual(vehicle_film.prepare(rigged, 4, None), (rigged, 4))
        with self.assertRaisesRegex(ValueError, "轮数"):
            vehicle_film.prepare(rigged, 6, None)
        with self.assertRaises(ValueError):
            vehicle_film.prepare(rigged[:-127], 4, None)
        with patch.object(media_budget, "slot", side_effect=TimeoutError), self.assertRaisesRegex(ValueError, "名额"):
            vehicle_film.prepare(rigged, 4, None)

    def test_verified_frames_resume_once_in_order_with_clean_environment(self):
        from PIL import Image

        def process(text, rc):
            child = Mock(stdout=io.StringIO(text))
            child.wait.return_value = rc
            return child

        with tempfile.TemporaryDirectory() as folder, \
             patch.dict(os.environ, OWLAGENT_RENDER_DEVICE="auto", OWL_VEHICLE_RESUME="99"), \
             patch.object(vehicle_film.animation3d, "_stop"), patch.object(procutil, "popen") as start:
            root = Path(folder)
            layout = (3,160,96,"standard","studio","side")
            for i in (0,1):
                Image.new("RGB",(160,96),"blue").save(root/f"{i:04}.png")
            notes = []
            logs = "OWL_DEVICE GPU\nOWL_FRAME 1 0.06\nOWL_FRAME 2 0.08\n"
            start.side_effect = [process(logs,1), process("OWL_DEVICE CPU\nOWL_FRAME 3 0.06\n",0)]
            vehicle_film._render("blender",root,layout,notes.append)
            self.assertEqual([call.kwargs["env"]["OWL_VEHICLE_RESUME"] for call in start.call_args_list],["0","2"])
            self.assertEqual(start.call_args.kwargs["env"]["OWL_VEHICLE_CPU"],"1")
            self.assertEqual(start.call_args.kwargs["env"]["OWL_VEHICLE_KEEP_GPU_TEXTURES"],"1")
            self.assertTrue(any("保留前 2 帧" in msg for msg in notes))
            start.reset_mock()
            start.side_effect = [process(logs,1), process("OWL_DEVICE CPU\nOWL_FRAME 1 0.06\n",0)]
            with self.assertRaisesRegex(ValueError,"构图"):
                vehicle_film._render("blender",root,layout,None)
            self.assertEqual(start.call_count,2)
            bad = root / "0001.png"
            for damage in ("wrong_size","truncated","cancel"):
                start.reset_mock()
                if damage == "truncated":
                    bad.write_bytes(bad.read_bytes()[:23])
                else:
                    Image.new("RGB",(160,96 if damage == "cancel" else 80),"blue").save(bad)
                start.side_effect = [process(logs,-15 if damage == "cancel" else 1)]
                with self.assertRaisesRegex(ValueError,"第 2"):
                    vehicle_film._render("blender",root,layout,None)
                self.assertEqual(start.call_count,1)

    def test_cpu_crash_only_retries_once_and_never_inherits_gpu_textures(self):
        from PIL import Image

        def child(text, code):
            process = Mock(stdout=io.StringIO("OWL_DEVICE CPU\n" + text))
            process.wait.return_value = code
            return process

        complete = "OWL_FRAME 1 0.12\n"
        more = "OWL_FRAME 2 0.11\nOWL_FRAME 3 0.09\n"
        layout = (3, 160, 96, "standard", "factory", "low")
        with tempfile.TemporaryDirectory() as folder, \
             patch.dict(os.environ, OWL_VEHICLE_KEEP_GPU_TEXTURES="1"), \
             patch.object(media_budget, "render_threads", return_value=7), \
             patch.object(vehicle_film.animation3d, "_stop"), patch.object(procutil, "popen") as launch:
            root = Path(folder)
            Image.new("RGB", (160, 96), "green").save(root/"0000.png")
            (root/"0001.png").write_bytes(b"broken")
            status = []
            launch.side_effect = [child(complete, 71), child(more, 0)]
            vehicle_film._render("blender", root, layout, status.append)
            envs = [call.kwargs["env"] for call in launch.call_args_list]
            self.assertEqual([e["OWL_VEHICLE_RESUME"] for e in envs], ["0", "1"])
            self.assertEqual([e["OWL_VEHICLE_KEEP_GPU_TEXTURES"] for e in envs], ["0", "0"])
            self.assertEqual([e["OMP_NUM_THREADS"] for e in envs], ["7", "3"])
            self.assertEqual(envs[-1]["OIDN_NUM_THREADS"], "3")
            self.assertTrue(any("3 个 CPU 线程" in m for m in status))
            for code, frames, count in ((71, complete, 2), (71, "", 1), (-15, complete, 1),
                                        (0xc000013a, complete, 1), (-1073741510, complete, 1)):
                with self.subTest(exit=code, frames=frames):
                    launch.reset_mock()
                    launch.side_effect = [child(frames, code), child("", 71)]
                    with self.assertRaisesRegex(ValueError, "渲染停在"):
                        vehicle_film._render("blender", root, layout, None)
                    self.assertEqual(launch.call_count, count)

    def test_missing_frames_cannot_resume_after_a_gpu_failure(self):
        def process(text, rc):
            child = Mock(stdout=io.StringIO(text))
            child.wait.return_value = rc
            return child

        with patch.dict(os.environ, OWLAGENT_RENDER_DEVICE="auto"), patch.object(vehicle_film.animation3d, "_stop"), \
             patch.object(procutil, "popen") as start:
            start.side_effect = [process("OWL_DEVICE GPU\n", 1),
                                 process("OWL_DEVICE CPU\nOWL_FRAME 1 0.08\n", 0)]
            vehicle_film._render("blender", Path("."), (1,), None)
            self.assertEqual(start.call_count, 2)
            self.assertEqual(start.call_args.kwargs["env"]["OWL_VEHICLE_CPU"], "1")
            start.reset_mock()
            start.side_effect = [process("OWL_DEVICE GPU\nOWL_FRAME 1 0.06\n", 1)]
            with self.assertRaisesRegex(ValueError, "第 1"):
                vehicle_film._render("blender", Path("."), (2,), None)
            self.assertEqual(start.call_count, 1)

    def test_route_timing_and_local_tools(self):
        for text, name in (("把配乐调整到 8 秒", "trim_video"), ("制作三维模型", "make_3d"),
                           ("拍摄搬运机器人跟拍", "rig_vehicle"), ("修复车轮与底盘", "rig_vehicle")):
            selected = tool_menu._initial(tools.TOOLS, [{"role":"user", "content":text}], (), [], "")
            self.assertIn(name, selected)

    def test_lock_timeout_and_release(self):
        with media_budget.slot("test-timing", 1):
            with self.assertRaises(TimeoutError), media_budget.slot("test-timing", 1, timeout=.01):
                self.fail("抢占其他用户名额")
        with media_budget.slot("test-timing", 1, timeout=.01):
            pass


class MediaQueue(unittest.TestCase):
    def test_single_preview_uses_only_spare_cpu_and_releases_its_own_ticket(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.dict(os.environ, OWLAGENT_DATA_ROOTS=root),
            patch.object(media_budget, "_preview_threads", return_value=2) as budget,
        ):
            with media_budget.vehicle_slot(False) as active:
                self.assertEqual(active, 0)
                notes = []
                with self.assertRaisesRegex(RuntimeError, "取消"):
                    with media_budget.vehicle_slot(True, notes.append) as reserve:
                        self.assertEqual(reserve, 2)
                        self.assertIn("CPU", notes[-1])
                        with (
                            self.assertRaises(media_budget.QueueTimeout),
                            media_budget.slot("frame-preview", 1, timeout=0),
                        ):
                            self.fail("预览不能并发启动第二个进程")
                        raise RuntimeError("取消")
                with media_budget.vehicle_slot(True) as reserve:
                    self.assertEqual(reserve, 2)
                with self.assertRaises(media_budget.QueueTimeout), media_budget.slot("blender", 1, timeout=0):
                    self.fail("预览退出后长片仍占用名额")
            with media_budget.vehicle_slot(True) as reserve:
                self.assertEqual(reserve, 0)
            self.assertEqual(budget.call_count, 2)
            self.assertEqual(list(media_budget.root().glob("*.wait")), [])

    def test_preview_falls_back_to_serial_when_memory_is_tight(self):
        import threading
        from concurrent.futures import ThreadPoolExecutor

        waited = threading.Event()

        def work():
            with media_budget.vehicle_slot(True, lambda message: waited.set()) as n:
                return n

        with (
            tempfile.TemporaryDirectory() as root,
            patch.dict(os.environ, OWLAGENT_DATA_ROOTS=root),
            patch.object(media_budget, "_preview_threads", return_value=0),
            ThreadPoolExecutor(max_workers=1) as pool,
        ):
            with media_budget.vehicle_slot(False):
                task = pool.submit(work)
                self.assertTrue(waited.wait(3))
                self.assertFalse(task.done())
            self.assertEqual(task.result(3), 0)
            self.assertFalse(list(media_budget.root().glob("*.wait")))

    def test_preview_can_use_recovered_memory_without_losing_the_blender_queue_position(self):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.dict(os.environ, OWLAGENT_DATA_ROOTS=root),
            patch.object(media_budget, "_preview_threads", side_effect=[0, 1]) as probe,
            patch.object(media_budget.time, "monotonic", side_effect=[20, 20, 20, 20, 21, 25]),
            patch.object(media_budget.time, "sleep") as pause,
            media_budget.vehicle_slot(False),
        ):
            notes = []
            with media_budget.vehicle_slot(True, notes.append) as threads:
                self.assertEqual(threads, 1)
                self.assertIn("等待", notes[0])
                self.assertIn("CPU", notes[-1])
                self.assertEqual(probe.call_count, 2)
                self.assertEqual(pause.call_count, 2)
                self.assertFalse(list(media_budget.root().glob("*.wait")))

    def test_preview_leaves_cores_and_memory_for_interactive_use(self):
        for cpus, active, total, free, expected in [
            (3, 1, 16, 8, 0),
            (4, 2, 16, 8, 1),
            (4, 2, 8, 6, 0),
            (4, 2, 16, 3, 0),
            (4, 3, 16, 8, 0),
            (6, 3, 16, 8, 2),
            (6, 6, 16, 8, 0),
            (12, 6, 12, 7, 0),
            (16, 8, 32, 4, 0),
            (16, 8, 32, 18, 3),
            (16, 1, 32, 18, 0),
            (24, 12, 32, 0, 0),
        ]:
            with (
                self.subTest(cpus=cpus, active=active),
                patch.object(media_budget, "cores", return_value=cpus),
                patch.object(media_budget, "render_threads", return_value=active),
                patch.object(media_budget, "_physical_memory", return_value=total * 2**30),
                patch.object(media_budget, "_free_memory", return_value=free * 2**30),
            ):
                self.assertEqual(media_budget._preview_threads(), expected)

    def test_arrival_order_and_ticket_cleanup(self):
        import concurrent.futures
        import threading
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, OWLAGENT_DATA_ROOTS=root):
            folder = media_budget.root()
            folder.mkdir()
            old = folder / "video-00000000000000000000-stale.wait"
            old.write_text("old")
            entered = []
            notices = [[], [], []]
            waiting = [threading.Event() for _ in notices]

            def work(i):
                def status(s):
                    notices[i].append(s)
                    waiting[i].set()
                with media_budget.slot("video", 1, status, timeout=10):
                    entered.append(i)

            with concurrent.futures.ThreadPoolExecutor(3) as pool:
                with media_budget.slot("video", 1):
                    jobs = []
                    for i in range(3):
                        jobs.append(pool.submit(work, i))
                        self.assertTrue(waiting[i].wait(5))
                    with self.assertRaises(media_budget.QueueTimeout), media_budget.slot("video", 1, timeout=.01):
                        self.fail("队列不能抢占使用中的视频名额")
                    with media_budget.slot("blender", 1, timeout=.1):
                        self.assertFalse(entered)
                for job in jobs:
                    job.result(timeout=10)
            self.assertCountEqual(entered, [0, 1, 2])
            if os.name == "nt":
                self.assertEqual(entered, [0, 1, 2])
                for i, events in enumerate(notices):
                    self.assertIn(f"第 {i+1} 位", events[0])
            self.assertTrue(all("排队结束" in events[-1] for events in notices))
            self.assertEqual(list(folder.glob("*.wait")), [old])

    def test_queue_heartbeat_and_limit(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, OWLAGENT_DATA_ROOTS=root):
            with media_budget.slot("video", 1), patch.object(media_budget, "time") as clock:
                clock.monotonic.side_effect = [0, 0, 5, 31, 65, 145]
                clock.monotonic_ns.return_value = 1000
                notes = []
                with self.assertRaises(media_budget.QueueTimeout), media_budget.slot("video", 1, notes.append, timeout=135):
                    self.fail("未取到名额")
            self.assertEqual(len(notes), 3)
            self.assertIn("已等待 65 秒", notes[-1])
            self.assertFalse(list(media_budget.root().glob("*.wait")))

    def test_short_checks_and_audio_not_behind_long_video(self):
        from contextlib import nullcontext
        with tempfile.TemporaryDirectory() as root, patch.object(media_budget, "slot", return_value=nullcontext()) as lock:
            source = Path(root) / "theme.wav"
            source.write_bytes(base64.b64decode(_tone()["b64"]))
            with patch.object(videoqa, "_run", return_value=Mock(returncode=0)):
                self.assertTrue(videoqa.decode_media("ffmpeg", str(source))["passed"])
                self.assertEqual(lock.call_args.args[0], "decode")
            with patch.object(procutil, "run", return_value=Mock(returncode=0)):
                for options, ext, lane in ((["-vn"], "aac", "audio-fit"), ([], "wav", "audio-fit"),
                                           (["-c:v", "copy"], "mp4", "audio-fit"), (["-c:v", "libx264"], "mp4", "video")):
                    out = Path(root) / ("out."+ext)
                    out.write_bytes(b"x")
                    self.assertTrue(screencut._run_render(["ffmpeg", *options, str(out)], str(out)))
                    self.assertEqual(lock.call_args.args[0], lane)
            with patch.object(media_budget, "slot", side_effect=media_budget.QueueTimeout):
                record = _file(b"test", "mp4")
                preserved, note = video_framing.finish(record, 6)
                self.assertIs(record, preserved)
                self.assertIn("排队超时", note)


class AudioLength(unittest.TestCase):
    def test_targets(self):
        for text, value in (("8 秒开场", 8), ("8-second logo", 8), ("片头 1.5 分钟", 90), ("10s", 10),
                            ("八秒纯音乐", 8), ("三十秒", 30), ("十五秒钟", 15), ("一分钟二十秒", 80),
                            ("一分半", 90), ("两分钟半", 150), ("时长：1分25秒", 85), ("半分钟", 30), ("全长八秒，前2秒弱起", 8),
                            ("0:08秒", None), ("10至15秒", None), ("第一秒", None),
                            ("前 8 秒弱起，后段增强", None), ("0:08", None), ("8-10 秒", None),
                            ("渐入 2 秒", None), ("每 2 秒一声钟", None), ("120bpm，10 秒后渐强", None), ("最后 2 秒淡出", None)):
            self.assertEqual(music_timing.target({"prompt": text}), value, text)
        for bad in (True, False, float("nan"), float("inf"), 0, -10, 8000, "x"):
            with self.assertRaises(ValueError):
                music_timing.target({"seconds": bad})

    def test_duration_with_units_and_separate_cues(self):
        for text, value in (("八秒半的片尾曲", 8.5), ("一分零五秒", 65), ("一分十秒半", 70.5),
                            ("一分半，最后两秒淡出", 90), ("1m30s instrumental", 90), ("8s片头", 8),
                            ("做一段8秒的音乐，前2秒弱起，最后1秒渐弱", 8), ("8秒半，前2秒低音", 8.5),
                            ("后8秒不要鼓点", None), ("过了3秒再开始演奏", None),
                            ("8秒片头，12秒片尾", None), ("在3秒处切换", None), ("8 to 12 seconds", None)):
            self.assertEqual(music_timing.target({"prompt": text}), value, text)
        self.assertEqual(music_timing.timed_prompt("时长八秒半，最后一秒减弱", 6), "时长6秒，最后一秒减弱")

    def test_duration_revisions_and_chinese_decimals(self):
        for phrase, seconds in (
            ("把7.24秒原曲延长到8秒，保留尾音", 8),
            ("从八秒改为三点二五秒，最后半秒收束", 3.25),
            ("视频8秒，配乐剪成6秒", 6),
            ("原时长8秒，调整为十点五秒", 10.5),
            ("总时长一分零八点五秒", 68.5),
            ("背景音乐，全长八点五秒", 8.5),
            ("时长8点5秒", 8.5),
            ("开头要2秒静音，音乐播放8秒", 8),
            ("trim the 12-second track to 8 seconds", 8),
            ("8 seconds, 1 second intro, 1 second outro", 8),
            ("an 8 second intro", 8),
            ("8s to 12s", None),
            ("8秒至12秒", None),
            ("8秒配乐，片尾改为2秒淡出", 8),
            ("原曲7秒，扩展至8秒或延长到12秒", None),
            ("不要超过8秒，前3秒升调", None),
            ("至少五秒，后两秒渐弱", None),
            ("3.5到5秒之间", None),
            ("全长一百八十秒", 180),
            ("一百零八秒", 108),
            ("六百零一秒", None),
            ("一千八百秒", None),
        ):
            with self.subTest(phrase=phrase):
                self.assertEqual(music_timing.target({"prompt": phrase}), seconds)
        self.assertEqual(music_timing.timed_prompt("从八秒改为三点二五秒，最后半秒收束", 6),
                         "从八秒改为6秒，最后半秒收束")
        self.assertEqual(music_timing.target({"prompt": "全长八点五秒", "seconds": 6}), 6)

    def test_timing_in_prompt_stays_consistent(self):
        self.assertEqual(music_timing.timed_prompt("时长8秒，前3秒弱起", 12), "时长12秒，前3秒弱起")
        self.assertIn("全长8秒", music_timing.timed_prompt("前两秒弱起，最后一秒收束", 8))
        self.assertEqual(music_timing.timed_prompt("30 seconds", 8), "8 seconds")
        self.assertEqual(music_timing.timed_prompt("16秒品牌配乐", 8), "8秒品牌配乐")

    def test_original_survives(self):
        raw = _tone()
        self.assertIs(music_timing.finish(raw, None, True)[0], raw)
        with patch.object(screencut, "_ffmpeg_bin", return_value="no-such-encoder"):
            saved, note = music_timing.finish(raw, 8, True)
            self.assertIs(raw, saved)
            self.assertIn("保留原曲", note)

    def test_timing_decoded_samples_and_pitch(self):
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")
        original = _tone()
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)/"test.mp3"
            for desired in (1.33, 1.9, 2., 2.12, 5.5):
                aligned, note = music_timing.finish(original, desired, True)
                self.assertIn(f"{desired:g} 秒", note)
                out.write_bytes(base64.b64decode(aligned["b64"]))
                res = procutil.run([ff, "-v", "error", "-i", str(out), "-ac", "1", "-ar", "48000",
                                    "-f", "s16le", "-"], capture_output=True, timeout=20)
                self.assertEqual(res.returncode, 0)
                data = np.frombuffer(res.stdout, "<i2").astype("f")
                self.assertEqual(len(data), round(desired*48000))
                self.assertGreater(np.std(data[-4800:]), 1000)
                tone = np.abs(np.fft.rfft(data[:48000])).argmax()
                self.assertLessEqual(abs(tone-440), 2)
            self.assertIs(music_timing.finish(original, 20, False)[0], original)

    def test_pure_loop_and_dialogue_music_keep_exact_duration(self):
        ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(ff):
            self.skipTest("需要音视频处理组件")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"配乐.wav"
            path.write_bytes(base64.b64decode(_tone(6)["b64"]))
            target = Path(tmp)/"整片.mp4"
            procutil.run([ff, "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=96x64:r=24:d=6",
                          "-an", "-c:v", "libx264", str(target)], timeout=15, check=True)
            for rows, bed in (([], (0, 6)), ([], (0, 3.25)), ([(4, 1, .2)], (0, 3.25)), ([(0, 1, 1)], None)):
                audio = project_audio.mix(ff, path, target, rows, 6., bed)
                self.assertAlmostEqual(audio["duration_s"], 6., delta=.001)
                self.assertTrue(videoqa.decode_media(ff, str(target))["passed"])
            with self.assertRaises(ValueError):
                project_audio.mix(ff, path, target, [], 6.)
            self.assertFalse(list(Path(tmp).glob(".mix*")))

    def test_local_bgm(self):
        if not screencut.ffmpeg_usable(screencut._ffmpeg_bin()):
            self.skipTest("需要音视频处理组件")
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, OWLAGENT_FS_ROOT=tmp), \
             patch.object(tools, "_ALLOW_FS_READ", True), patch("owlagent_engine.music.generate_music") as submit:
            path = Path(tmp)/"片头.wav"
            source = base64.b64decode(_tone()["b64"])
            path.write_bytes(source)
            out = mediatools.tool_trim_video({"source_path": path.name, "finish": "music", "seconds": 3})
            self.assertIsInstance(out, dict, str(out)[:190])
            self.assertAlmostEqual(out["side"]["file"]["duration_s"], 3, delta=.04)
            self.assertEqual(path.read_bytes(), source)
            submit.assert_not_called()


class Framing(unittest.TestCase):
    def test_prompt(self):
        for prompt in ("全车入镜，停在货架前", "整车完整入镜", "全景，主体不要裁切", "不要特写，主体不要被裁切"):
            self.assertTrue(video_framing.requested({"prompt": prompt}))
        for prompt in ("车轮特写再给整车全景", "从画外驶入直到全车入镜", "半身人像", "一段音乐"):
            self.assertFalse(video_framing.requested({"prompt": prompt}))
        self.assertFalse(video_framing.requested({"framing": "free", "prompt": "全车展示"}))

    @staticmethod
    def move(initial, stop):
        frames = np.full((96, 108, 192, 3), 190, dtype=np.uint8)
        for frame, x in zip(frames, np.linspace(initial, stop, len(frames)).astype(int)):
            for left, right, value in ((x, x+64, 50), (x+8, x+15, 102), (x+45, x+53, 95)):
                frame[30:86, max(0, left):max(0, right)] = value
        return frames

    def test_camera_intent_preserved(self):
        for prompt in ("不要整车入镜，只展示轮胎", "无需拍全车，重点展示轮胎", "不用拍摄整车", "不需要完整展示产品",
                       "整车从左边入画，然后从右侧出画", "从车轮向外拉到整车全景", "固定机位，整车驶入再驶离",
                       "do not show the full vehicle", "full vehicle enters from the left then exits frame"):
            self.assertFalse(video_framing.requested({"prompt": prompt}), prompt)
        for prompt in ("整车全程都在画面里，镜头请勿切到特写", "主体全程不出框", "全车入镜，不要驶出画面",
                       "请不要裁切整车，别拍特写", "避免整车被裁切", "不要整车出框", "产品始终完整入镜，不要推近", "keep the full vehicle in frame, no close-ups"):
            self.assertTrue(video_framing.requested({"prompt": prompt}), prompt)
        self.assertTrue(video_framing.requested({"framing": "full", "prompt": "从车轮拉到整车全景"}))
        self.assertFalse(video_framing.requested({"framing": "free", "prompt": "主体全程不出框"}))

    def test_tracking_directions_and_exclusions(self):
        for text in ("完整展现产品", "全景单镜头，车体完整露出", "全车入镜，不要从画外驶入", "保留全景，不要特写，主体不能出画",
                     "主体不能超出画面", "转台展示，保证主体始终在画面内", "keep the whole AGV in frame",
                     "The entire vehicle must stay in the shot", "full vehicle, no close-ups"):
            self.assertTrue(video_framing.requested({"prompt": text}), text)
        for text in ("产品由画外进入画面，停稳后整车可见", "整车从画面外进入", "全车展示，最后驶出画面",
                     "全车中景后切换局部", "the full vehicle enters the frame", "背景完整展示"):
            self.assertFalse(video_framing.requested({"prompt": text}), text)
        self.assertTrue(video_framing.requested({"prompt":"先特写", "framing":"full"}))

    def test_entry_exit_and_intended_static(self):
        frames = self.move(-35, 95)
        for variant in (frames, frames[:, :, ::-1], frames.transpose(0, 2, 1, 3)):
            start, end = video_framing.safe_window(variant, 24)
            self.assertGreaterEqual(start, 30)
            self.assertLess(start, 48)
            self.assertEqual(end, len(frames))
        start, end = video_framing.safe_window(frames[::-1], 24)
        self.assertEqual(start, 0)
        self.assertLessEqual(end, 66)
        self.assertEqual(video_framing.safe_window(self.move(14, 109), 24), (0, 96))
        self.assertIsNone(video_framing.safe_window(self.move(-20, -20), 24))

    def test_do_not_drop_reference_or_retime_audio(self):
        probe = {"audio": None, "video":{"duration_s": 6., "fps":24, "width":1920, "height":1080}}
        with patch.object(videoqa, "probe_media", return_value=probe), \
             patch.object(video_framing, "_inspect", return_value=(1.5,6.0)), patch.object(video_framing, "_ff") as encode:
            changed, note = video_framing.protect("ffmpeg", "source.mp4", "dest.mp4", 6, keep_first=True)
            self.assertFalse(changed)
            self.assertIn("首帧", note)
            probe["audio"] = {"codec": "aac"}
            self.assertFalse(video_framing.protect("ffmpeg", "source.mp4", "dest.mp4", 6)[0])
            encode.assert_not_called()

    def test_broken_video_kept_and_no_retries(self):
        record = _file(b"not-an-mp4", "mp4")
        with patch.object(tools, "_VIDEO_GEN", {"model": "MiniMax-Hailuo-2.3", "baseURL": "https://api.minimaxi.com/v1"}), \
             patch("owlagent_engine.video.generate_video", return_value=record) as generate, \
             patch.object(tools, "_VIDEO_FORMAT", None):
            result = mediatools.tool_make_video({"prompt": "全车入镜", "seconds": 6})
            generate.assert_called_once()
            self.assertIn("完整", generate.call_args.args[3])
            self.assertIn("保留原片", result["text"])
            self.assertEqual(result["side"]["video"]["b64"], record["b64"])
