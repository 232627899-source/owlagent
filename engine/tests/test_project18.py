"""成套项目只使用用户指定的已授权输入，不依赖本机模型和客户文件。"""
import csv
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from owlagent_engine import agent, animation3d, motionqa, project, project_edit, project_plan, tools


class ProjectTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_exact_suffix(self):
        from docx import Document
        doc = Document()
        table = doc.add_table(rows=0, cols=3)
        def add(*values):
            for cell, v in zip(table.add_row().cells, values):
                cell.text = v
        add("型号", "起升高度", "额定负载")
        add("ST-03X", "3000mm", "2t")
        add("ST-03", "50–1000mm（选装 2400mm）", "1t")
        path = self.root / "手册.docx"
        doc.save(path)
        self.assertEqual(project_plan.specs(path, "st-03"), [("起升高度", "50–1000mm（选装 2400mm）"), ("额定负载", "1t")])
        add("ST-03", "3200mm", "9t")
        doc.save(path)
        with self.assertRaisesRegex(ValueError, "唯一"):
            project_plan.specs(path, "ST-03")
        self.assertTrue(project_plan.matches_model("ST-03_正面", "st-03"))
        self.assertFalse(project_plan.matches_model("ST-03X", "ST-03"))
        self.assertFalse(project_plan.matches_model("ST-03-V2", "ST-03"))

    def test_untrusted_paths(self):
        for raw in ("../客户", "..", "", r"\\office\shared", "//server/root"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                project_plan.inputs(raw)

    def test_trigger_is_current_explicit_user_only(self):
        for message in ("/整套方案 测试目录\n试下", [{"type": "text", "text": "/整套方案 测试目录"}]):
            with patch.object(project, "deliver", return_value=[]) as job:
                events = list(agent.run_agent([{"model": "test"}], [{"role": "user", "content": message}]))
                job.assert_called_once()
                self.assertEqual(events[-1]["type"], "done")

    def test_disabled_and_unattended(self):
        with patch.object(tools, "_ALLOW_SHELL", True):
            for key in project._REQUIRED:
                enabled = dict.fromkeys(project._REQUIRED - {key})
                with patch.object(project, "_build") as job:
                    result = list(project.deliver([], "", enabled))
                    job.assert_not_called()
                    self.assertIn(key, result[0]["text"])
            with patch.object(tools, "_UNATTENDED", True), patch.object(project, "_build") as job:
                list(project.deliver([], "", dict.fromkeys(project._REQUIRED)))
                job.assert_not_called()

    def test_selection_without_prices_or_contacts(self):
        cues = [dict(start_s=1., end_s=4., text=v) for v in ("升高到7.8m", "扫码联系", "进叉试验")]
        for k in ("升高", "扫码", "没有"):
            with self.assertRaises(ValueError):
                project_plan.select_cues(cues, [k], 5)
        self.assertEqual(project_plan.select_cues(cues, ["进叉"], 5), [cues[2]])
        with self.assertRaises(ValueError):
            project_plan.select_cues(cues, ["进叉"], 3)
        with self.assertRaises(ValueError):
            project_plan.select_cues(cues, ["进叉", "试验"], 5)

    def test_auto_footage_requires_unique_action_and_avoids_series_figures(self):
        fields = {"动作": ["识别叉孔", "托盘放上横梁"]}
        cues = [dict(start_s=i*2., end_s=i*2.+1., text=v) for i, v in
                enumerate(["托盘搬运、上货架", "识别叉孔", "上货架、码垛", "横梁高度 8.5m"])]
        self.assertEqual(project_plan.choose_footage(fields, cues, 10), [cues[1], cues[2]])
        with self.assertRaises(ValueError):
            project_plan.choose_footage({"动作": ["充电"]}, cues, 10)

    def test_duration_and_marker_boundary(self):
        scene = dict(size=[1920, 1080], fps=60)
        for quality in ("预览", "标准", "精细"):
            req, takes, fps = project.segments(scene, [dict(name="动作", start=23, end=98)], quality)
            self.assertEqual(30, fps)
            self.assertLess(takes[0]["last"], 98)
            self.assertGreaterEqual(takes[0]["first"], 23)
            self.assertEqual(len(req["frames"]), len(set(req["frames"])))
        with self.assertRaises(ValueError):
            project.segments(scene, [dict(name="超短", start=1, end=2)], "预览")

    def test_label_applies_only_to_matching_cue(self):
        brief = "型号：ST-03\n主题：堆高试验\n动作：进叉、上架\n待确认：横梁标高\n"
        fields = project_plan.brief(brief + "实拍注记：上架｜4,64,25,16｜动作示例")
        cues = [{"text": "检测叉孔"}, {"text": "托盘上架"}]
        project_plan.attach_labels(fields, cues)
        self.assertNotIn("注记", cues[0])
        self.assertEqual(cues[1]["注记"], dict(area=[4, 64, 25, 16], label="动作示例"))
        for invalid in ([{"text": "别的镜头"}], [{"text": "上架"}, {"text": "再次上架"}]):
            with self.assertRaises(ValueError):
                project_plan.attach_labels(fields, invalid)
        for area in ("0,0,100,100", "90,30,20,20", "0,0,-1,10", "nan,4,20,10", "0,0,8"):
            with self.assertRaises(ValueError):
                project_plan.brief(brief + f"实拍注记：上架|{area}|流程演示")

    def test_original_annotation_stays_inside_video(self):
        from PIL import Image
        from owlagent_engine import screencut
        font = screencut._bundled_subtitle_font()
        if not font:
            self.skipTest("需要媒体组件字体")
        target = self.root / "注记.png"
        cue = {"注记": dict(area=[4, 64, 25, 16], label="上架动作示例")}
        for paired, inside, outside in ((False, (180, 760), (200, 940)), (True, (56, 680), (1200, 680))):
            project_edit._plate(target, {"型号": "T-1"}, "设备上架", 1, 1, paired=paired,
                                real=cue, source=dict(width=1920, height=1080), cg_size=(1280, 720))
            with Image.open(target) as plate:
                self.assertEqual(plate.getpixel(inside)[3], 255)
                self.assertEqual(plate.getpixel(outside)[3], 0)
                self.assertEqual(plate.getpixel((320, 832 if paired else 1000))[3], 0)

    def test_unique_action_accepts_text_but_ambiguous_shots_require_a_choice(self):
        shots = [{"name": "s1 stacker in aisle"}]
        fields = {"动作": ["堆高车巷道转运"], "主题": "现场试验"}
        answer = "调整托盘方向，记录堆高车驶入巷道后的最小净距。"
        with patch("owlagent_engine.digest._summarize", return_value=answer):
            self.assertEqual(project_plan.plan([], "试验", fields, shots), (shots, [answer]))
            with self.assertRaises(ValueError):
                project_plan.plan([], "试验", fields, shots + [{"name": "s2 stacker in aisle"}])

    def test_action_captions_align_with_each_shot(self):
        base = "型号：ST-03\n主题：仓库试验\n动作：识别叉孔、托盘上架\n待确认：横梁标高\n三维字幕："
        data = project_plan.brief(base + "确认叉孔位置｜记录落托位置，检查退叉余量")
        self.assertEqual(project_edit._line("托盘上架", data, 1), "记录落托位置，检查退叉余量")
        for invalid in ("缺一条", "第一句｜", "已识别|" + "长" * 29):
            with self.assertRaises(ValueError):
                project_plan.brief(base + invalid)
        self.assertEqual(project_edit._line("轮组特写", {}, 0), "轮组特写")

    def test_concrete_measurement_required_when_named_by_user(self):
        fields = {"动作": ["堆高车巷道转运"], "主题": "现场试验"}
        shot = {"name": "s1 stacker in aisle"}
        bad = "改变巷道转运方向，记录堆高车巷道转运角度。"
        with patch("owlagent_engine.digest._summarize", return_value=bad):
            _, checks = project_plan.plan([], "转运时测最窄净距", fields, [shot])
            self.assertIn("最小净距", checks[0])
            self.assertNotIn("角度", checks[0])

    def test_multiple_actions_keep_their_own_measures(self):
        actions = ["识别叉孔", "堆高车巷道转运", "托盘上架"]
        raw = "改变条件：叉车在巷道中转运货物。记录量：检查托盘偏转角度，测量最窄净距，确认横梁位置和退叉余量。"
        check = project_plan._trial_method(actions[1], actions, "核对偏转、净距、横梁与退叉", raw, [])
        self.assertIn("净距", check)
        for other in ("偏转", "退叉", "横梁"):
            self.assertNotIn(other, check)
        self.assertFalse(project_plan._misplaced_measure("上架及巷道转弯", actions, "", "记录横梁、净距及退叉余量"))

    def test_plate_safe_area_and_aspect(self):
        from PIL import Image
        from owlagent_engine import screencut
        if not screencut._bundled_subtitle_font():
            self.skipTest("需要媒体组件字体")
        target = self.root / "动作条.png"
        fields = {"主题": "三维设备展示", "型号": "T-1", "三维字幕": ["试" * 28]}
        for size in ((1280, 720), (720, 1280), (1080, 1080)):
            project_edit._plate(target, fields, "进叉", 1, 1, cg_size=size, standalone=True)
            with Image.open(target) as image:
                self.assertEqual(image.size, size)
                self.assertEqual(image.getpixel((size[0]//2, size[1]//2))[3], 0)
                x0, y0, x1, y1 = image.getbbox()
                self.assertGreater(min(x0, y0, size[0]-x1, size[1]-y1), 0)
                self.assertTrue(200 < image.getpixel((size[0]//2, round(size[1]*.873)))[3] <= 255)

    def test_layout(self):
        a, b = [1, 2], [3, 4]
        self.assertEqual(project_edit._timeline(a, b, "对照"), [(0, 0), (1, 1)])
        self.assertEqual(project_edit._timeline(a, b, "分段")[1], (1, None))
        self.assertEqual(project_edit._timeline(a, b, "交替")[1], (None, 0))
        self.assertEqual(len(project_edit._timeline(a, [1], "交替")), 3)

    def test_marker_id_and_quality_guard(self):
        shots = [{"name": "s1 reach truck in aisle"}, {"name": "s2 stacker in aisle"}]
        fields = {"动作": ["堆高车巷道转运"], "主题": "现场试验"}
        with patch("owlagent_engine.digest._summarize", return_value='{"shot":"s2","check":"已通过100%"}'):
            takes, checks = project_plan.plan([], "测试", fields, shots)
            self.assertEqual(takes, shots[1:])
            self.assertNotIn("100%", checks[0])
        for result in ('{"shot":-1}', '{"shot":5,"check":"abc"}', '{"shots":[1,2]}', '没找到'):
            with patch("owlagent_engine.digest._summarize", return_value=result), self.assertRaises(ValueError):
                project_plan.plan([], "测试", fields, shots)

    def test_validate_fields(self):
        brief = "型号：ST-03\n主题：堆高试验\n动作：进叉、上架\n实拍：识别\n待确认：横梁标高"
        self.assertEqual(len(project_plan.brief(brief)["动作"]), 2)
        for tail in ("版式：对照", "机位：N5", "画质：INVALID", "型号：??"):
            with self.assertRaises(ValueError):
                project_plan.brief(brief + "\n" + tail)

    def test_motion_missing_read(self):
        with patch.object(tools, "visible_catalog", return_value={}):
            r = animation3d.tool_showcase_animation(dict(action="motion_check", path="test.csv"))
            self.assertTrue(r["side"]["error"])

    def test_motion_door_start_and_later_closing(self):
        source = self.root / "motion.csv"
        def write(rows):
            with source.open("w", encoding="utf-8-sig", newline="") as fp:
                writer = csv.writer(fp)
                writer.writerow(["总帧号从零起", "镜头", "动作阶段", "门开度", "沿车头方向速度毫米每秒", "车身距固定物毫米"])
                writer.writerows(rows)
        rows = [[0, 1, "车头先出梯", .2, 0, 150], [1, 1, "车头先出梯", 1, 320, 300],
                [2, 1, "车头先出梯", .2, 120, 800]]
        write(rows)
        report = motionqa.inspect_motion(source)
        self.assertEqual(report["errors"], 0)
        self.assertEqual(report["doorStarts"], 1)
        self.assertEqual(report["unmeasured"]["车体左叉距固定物毫米"], 3)
        rows[1][3] = .4
        rows[2][-1] = -2
        write(rows)
        self.assertEqual(motionqa.inspect_motion(source)["errors"], 2)
        rows[2][-1] = "NaN"
        write(rows)
        with self.assertRaises(ValueError):
            motionqa.inspect_motion(source)
        write([rows[0], rows[2]])
        with self.assertRaisesRegex(ValueError, "帧号"):
            motionqa.inspect_motion(source)

    def test_failed_build_cannot_deliver_partial(self):
        with patch.object(tools, "_ALLOW_SHELL", True), patch.object(tools, "_UNATTENDED", False), \
                patch.object(project, "_build", side_effect=ValueError("不完整")):
            events = list(project.deliver([], "测试", dict.fromkeys(project._REQUIRED)))
            self.assertEqual([e["type"] for e in events], ["error"])
