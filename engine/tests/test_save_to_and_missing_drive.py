# -*- coding: utf-8 -*-
"""save_to 真落地 + 这台电脑上没有的盘直接按 C 盘同样的位置办（2026-09-26 两份自检 F-03；用户：用户电脑或云服务器
可能只有 C 盘——「不单单是提示错误并建议其他位置，而是直接写入 C 盘」）。钉死：
① 写文件 / 另存到：路径的盘这台电脑上没有 → 直接写进系统盘同样的位置，回执写明；拿原来的路径读得回；
② 删除绝不替换盘符（免得误删 C 盘上同名的东西），只点明 C 盘同样的位置有什么；
③ save_to 三种写法：相对＝本对话工作区里的文件夹（没有就建）/ 绝对＝本机那个位置 / 「桌面」照旧交给系统；
   同名不覆盖；密钥 / 系统目录照旧拒；工作区以外没写权限就交给系统、云端只认工作区；回执写明落在哪、没落成为什么；
④ 每次工具调用只说本次换过的盘。
「这台电脑上没有的盘」用一个真不存在的盘符模拟；系统盘指到临时目录（绝不往真 C 盘根上写）。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import fsafety, tools  # noqa: E402


def _absent_letter():
    for c in "ZYXWVUTSRQPONMLKJIHGFE":
        if not os.path.exists(c + ":\\"):
            return c
    return ""


@unittest.skipUnless(os.name == "nt" and _absent_letter(), "只在 Windows 且能找到一个不存在的盘符时跑")
class TestMissingDriveGoesToSystemDrive(unittest.TestCase):
    def setUp(self):
        self.L = _absent_letter()
        self.tmp = tempfile.mkdtemp(prefix="oa_drive_")
        self.sysd = os.path.join(self.tmp, "sysdrive")
        self.ws = os.path.join(self.tmp, "ws")
        os.makedirs(self.sysd)
        os.makedirs(self.ws)
        self._env = mock.patch.dict(os.environ, {"SystemDrive": self.sysd, "OWLAGENT_FS_ROOT": self.ws, "OWLAGENT_APP_DATA": self.tmp, "OWLAGENT_PUBLIC_MODE": ""})
        self._env.start()
        self._w, self._r = tools._ALLOW_FS_WRITE, tools._ALLOW_FS_READ
        tools.set_fs_write(True)
        tools.set_fs_read(True)
        tools._READ_SERVED.clear()
        fsafety.drain_drive_remap_note()

    def tearDown(self):
        tools.set_fs_write(self._w)
        tools.set_fs_read(self._r)
        tools._READ_SERVED.clear()
        fsafety.drain_drive_remap_note()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_write_goes_to_system_drive_and_reads_back_by_the_original_path(self):
        want = f"{self.L}:\\项目\\说明.txt"
        out, _ = tools.run_tool("write_file", {"path": want, "content": "你好，只有 C 盘"})
        real = os.path.join(self.sysd, "项目", "说明.txt")
        self.assertTrue(os.path.isfile(real), out)
        self.assertIn(f"没有 {self.L} 盘", out)
        self.assertIn(real, out, "回执写明实际写到哪")
        back, _ = tools.run_tool("read_file", {"path": want})
        self.assertIn("你好，只有 C 盘", back, "拿原来那个路径读得回")

    def test_reads_say_the_drive_was_swapped_up_front_in_read_wording(self):
        # 2026-09-27 云端自检 F-15：读文件时「换过盘」那句挂在末尾、又是写文件的口吻，模型和用户都没看出来
        miss, _ = tools.run_tool("read_file", {"path": f"{self.L}:\\需求文档\\偏好.md"})
        self.assertTrue(miss.startswith(f"（这台电脑上没有 {self.L} 盘"), miss[:80])
        self.assertIn("已按", miss)
        self.assertIn("那里也没有。", miss)
        self.assertNotIn("已直接按", miss, "读的回执不用写文件的口吻")
        real = os.path.join(self.sysd, "需求文档", "偏好.md")
        os.makedirs(os.path.dirname(real))
        Path(real).write_text("C 盘上同名的那份", encoding="utf-8")
        tools._READ_SERVED.clear()
        hit, _ = tools.run_tool("read_file", {"path": f"{self.L}:\\需求文档\\偏好.md"})
        self.assertTrue(hit.startswith(f"（这台电脑上没有 {self.L} 盘"), hit[:80])
        self.assertIn("可能不是原来那台电脑上的那份", hit)
        self.assertIn("C 盘上同名的那份", hit)
        gone, _ = tools.run_tool("list_dir", {"path": f"{self.L}:\\没有这个夹"})
        self.assertIn("那里也没有。", gone)
        self.assertEqual(gone.count(f"没有 {self.L} 盘"), 1, "只说一次（开头说过，末尾不再重复）")

    def test_delete_never_swaps_the_drive(self):
        real = os.path.join(self.sysd, "项目", "别删.txt")
        os.makedirs(os.path.dirname(real))
        Path(real).write_text("留着", encoding="utf-8")
        out, _ = tools.run_tool("delete_file", {"path": f"{self.L}:\\项目\\别删.txt"})
        self.assertTrue(os.path.isfile(real), "删除绝不替换盘符去删 C 盘上的同名文件")
        self.assertIn("删除不会替换盘符", out)
        self.assertIn(real, out, "点明 C 盘同样的位置有它")

    def test_save_to_on_missing_drive_lands_on_system_drive(self):
        out, side = tools.run_tool("make_document", {"content": "# 周报\n正文", "format": "txt", "title": "周报", "save_to": f"{self.L}:\\报告"})
        real = os.path.join(self.sysd, "报告", "周报.txt")
        self.assertTrue(os.path.isfile(real), out)
        self.assertIn("已存到：" + real, out)
        self.assertIn(f"没有 {self.L} 盘", out)
        self.assertEqual(side["file"].get("saved_path"), real, "真实路径交给文件卡片")
        self.assertNotIn("save_to", side["file"], "已经落好的不再交给系统二次落")

    def test_a_failed_command_naming_a_missing_drive_is_pointed_out(self):
        out = tools._run_shell(f"dir {self.L}:\\项目", {})
        text = out["text"] if isinstance(out, dict) else out
        self.assertIn(f"这台电脑上没有 {self.L} 盘", text)
        self.assertIn(f"没有 {self.L} 盘", out["side"]["shell"].get("hint", ""), "终端卡片上也有这句人话")
        ok = tools._run_shell("echo 你好", {})
        self.assertNotIn("这台电脑上没有", ok["text"] if isinstance(ok, dict) else ok)

    def test_each_call_only_reports_its_own_drive_swap(self):
        tools.run_tool("write_file", {"path": f"{self.L}:\\a.txt", "content": "x"})
        fsafety.remap_missing_drive(f"{self.L}:\\工具以外换过一次")  # 工具调用以外留下的记录，不能串进下一次回执
        out, _ = tools.run_tool("write_file", {"path": os.path.join(self.ws, "b.txt"), "content": "y"})
        self.assertNotIn("盘同样的位置办", out)


class TestSaveToLandsWhereAsked(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_saveto_")
        self.ws = os.path.join(self.tmp, "ws")
        os.makedirs(self.ws)
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.ws, "OWLAGENT_APP_DATA": self.tmp, "OWLAGENT_PUBLIC_MODE": ""})
        self._env.start()
        self._w = tools._ALLOW_FS_WRITE
        tools.set_fs_write(True)

    def tearDown(self):
        tools.set_fs_write(self._w)
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make(self, save_to, title="自检测试"):
        return tools.run_tool("make_document", {"content": "# 自检\n正文一段", "format": "txt", "title": title, "save_to": save_to})

    def test_relative_goes_into_a_workspace_folder(self):
        out, side = self._make("自检临时")
        real = os.path.join(self.ws, "自检临时", "自检测试.txt")
        self.assertTrue(os.path.isfile(real), out)
        self.assertIn("已存到：" + real, out)
        self.assertEqual(side["file"]["saved_path"], real)
        # 2026-09-27 第三份本机自检 F-06：存进工作区子文件夹的，根目录不再另留一份（以前两份，列目录 / 搜文件全吃重复）；
        #   下一轮按名接着加工靠「存放位置」登记——按名读得到、本对话已有文件清单里有它
        self.assertFalse(os.path.isfile(os.path.join(self.ws, "自检测试.txt")), "根目录不再多留一份")
        tools._READ_SERVED.clear()
        back = tools.tool_read_file({"path": "自检测试.txt"})
        back = back["text"] if isinstance(back, dict) else back
        self.assertIn("自检", back, "按名读得到存进子文件夹的那一份")
        self.assertNotIn("替代结果", back, "裸名找到的就是它本身，不算替代")
        self.assertIn("自检临时/自检测试.txt", [f["name"] for f in tools.list_conversation_files()])

    def test_absolute_folder_and_never_overwrite(self):
        dest = os.path.join(self.tmp, "项目夹")
        os.makedirs(dest)
        Path(dest, "自检测试.txt").write_text("用户原来的", encoding="utf-8")
        out, _ = self._make(dest)
        self.assertEqual(Path(dest, "自检测试.txt").read_text(encoding="utf-8"), "用户原来的", "同名绝不覆盖")
        self.assertTrue(Path(dest, "自检测试 (2).txt").is_file(), out)
        self.assertIn("自检测试 (2).txt", out)

    def test_desktop_is_left_to_the_system(self):
        out, side = self._make("桌面")
        self.assertEqual(side["file"].get("save_to"), "桌面", "「桌面」照旧交给系统落")
        self.assertIn("存到桌面由系统来做", out)

    def test_a_file_name_that_hits_the_key_red_line_is_refused(self):
        out, _ = self._make("自检临时", title="id_rsa")
        self.assertIn("没存到", out)
        self.assertFalse(os.path.exists(os.path.join(self.ws, "自检临时", "id_rsa.txt")))

    def test_red_lines_still_refuse(self):
        out, side = self._make(os.path.join(os.path.expanduser("~"), ".ssh"))
        self.assertIn("没存到", out)
        self.assertNotIn("save_to", side["file"])
        self.assertFalse(os.path.exists(os.path.join(os.path.expanduser("~"), ".ssh", "自检测试.txt")))

    def test_outside_workspace_without_write_permission(self):
        tools.set_fs_write(False)
        dest = os.path.join(self.tmp, "别处")
        out, side = self._make(dest)
        self.assertFalse(os.path.exists(dest), "没写权限时引擎不往工作区以外写")
        self.assertIn("没有写本机文件的权限", out)
        self.assertEqual(side["file"].get("save_to"), dest, "交给系统按原来的规矩办（用户主目录里的能存）")
        with mock.patch.dict(os.environ, {"OWLAGENT_PUBLIC_MODE": "1"}):
            out2, side2 = self._make(dest, title="云端")
        self.assertIn("云端只能存进本对话的工作区", out2)
        self.assertNotIn("save_to", side2["file"])

    def test_relative_without_a_workspace(self):
        with mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": ""}):
            out, side = self._make("自检临时")
        self.assertIn("没有对话工作区", out)
        self.assertNotIn("save_to", side["file"])

    def test_the_model_is_told_the_three_ways(self):
        desc = tools.TOOLS["make_document"]["parameters"]["properties"]["save_to"]["description"]
        for w in ("桌面", "相对位置", "绝对路径", "同名不覆盖"):
            self.assertIn(w, desc)
        self.assertEqual("C 盘" in desc, os.name == "nt", "没有那个盘时落到哪：只有 Windows 有盘符，别的系统不该提")

    def test_organize_materials_destination_passes_the_write_gate(self):
        out = tools.tool_organize_materials({"save_to": os.path.join(os.path.expanduser("~"), ".ssh", "整理"), "source_folder": self.ws})
        self.assertIn("整理结果不能放到那里", out)


if __name__ == "__main__":
    unittest.main()
