"""2026-09-24 本机与随包 Python 升级那天顺带查出的问题（全仓编译扫描：3 处「无效转义」+ 1 处路径被吃成控制字符）。
无效转义那几处由 verify 的「引擎编译检查」钉住（-W error::SyntaxWarning·强制全部重编·测试目录一并编）；这里钉用户看得见的那一处。"""
import sys
import unittest

from owlagent_engine import tools  # noqa: F401  先 tools（引擎模块互相引用，反过来先导子模块会循环导入）
from owlagent_engine.cutouttools import tool_cutout_batch


class TestCutoutPromptPath(unittest.TestCase):
    def test_missing_folder_prompt_shows_the_whole_example_path(self):
        out = tool_cutout_batch({})
        example = {"win32": "C:\\...\\项目\\assets", "darwin": "/Users/.../项目/assets"}.get(sys.platform, "/home/.../项目/assets")
        self.assertIn("（如 " + example + "）", out, "例子路径要原样显示给用户")
        self.assertNotIn("\x07", out, "从前 \\a 被当成响铃控制字符：assets 开头的 a 丢了、还夹着一个看不见的字符")


if __name__ == "__main__":
    unittest.main()
