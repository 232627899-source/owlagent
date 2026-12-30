# -*- coding: utf-8 -*-
"""RWR-M15 · 模块目录与装配器合同测试：声明校验·循环拒·依赖序启动·排空停止·BROKEN 诊断·能力目录。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.module_assembler import (  # noqa: E402
    ModuleAssembler, ModuleSpec, ModuleState,
)


class TestValidation(unittest.TestCase):
    def test_missing_dependency_rejected(self):
        asm = ModuleAssembler()
        asm.register(ModuleSpec("tool_a", deps=["nonexistent"]))
        with self.assertRaises(ValueError):
            asm.validate()

    def test_circular_dependency_rejected(self):
        asm = ModuleAssembler()
        asm.register(ModuleSpec("a", deps=["b"]))
        asm.register(ModuleSpec("b", deps=["a"]))
        with self.assertRaises(ValueError):
            asm.validate()

    def test_self_dependency_rejected(self):
        asm = ModuleAssembler()
        asm.register(ModuleSpec("a", deps=["a"]))
        with self.assertRaises(ValueError):
            asm.validate()

    def test_duplicate_id_rejected(self):
        asm = ModuleAssembler()
        asm.register(ModuleSpec("a"))
        with self.assertRaises(ValueError):
            asm.register(ModuleSpec("a"))

    def test_valid_passes_and_checked(self):
        asm = ModuleAssembler()
        asm.register(ModuleSpec("base"))
        asm.register(ModuleSpec("mid", deps=["base"]))
        asm.register(ModuleSpec("top", deps=["mid"]))
        order = asm.validate()
        self.assertEqual(order[0], "base")
        self.assertEqual(order[-1], "top")
        for m in asm._modules.values():
            self.assertEqual(m.state, ModuleState.CHECKED)


class TestStartupOrder(unittest.TestCase):
    def test_dependency_order(self):
        """依赖序：base 先 READY，mid 后，top 最后。"""
        startup_order = []
        asm = ModuleAssembler()
        asm.register(ModuleSpec("base", start=lambda: startup_order.append("base")))
        asm.register(ModuleSpec("mid", deps=["base"], start=lambda: startup_order.append("mid")))
        asm.register(ModuleSpec("top", deps=["mid"], start=lambda: startup_order.append("top")))
        started = asm.start_all()
        self.assertEqual(len(started), 3)
        self.assertEqual(startup_order, ["base", "mid", "top"], "被依赖者先启动")

    def test_broken_dependency_skips_dependents(self):
        """启动失败 → BROKEN（诊断保留）；依赖它的跳过（不启动）。"""
        asm = ModuleAssembler()
        def boom():
            raise RuntimeError("数据库连不上")
        asm.register(ModuleSpec("db", start=boom))
        asm.register(ModuleSpec("cache", deps=["db"], start=lambda: None))
        asm.register(ModuleSpec("api", deps=["cache"], start=lambda: None))
        started = asm.start_all()
        self.assertEqual(len(started), 0, "三个全没启动（db BROKEN→cache 跳过→api 跳过）")
        self.assertEqual(asm.get("db").state, ModuleState.BROKEN)
        self.assertIn("数据库连不上", asm.get("db").diagnostic)
        self.assertIn("跳过", asm.get("cache").diagnostic)


class TestStopWithDrain(unittest.TestCase):
    def test_reverse_order_with_drain(self):
        """逆依赖序停止：top 先 drain+stop，base 最后。"""
        stop_order = []
        drained = []
        def make_drain(name):
            def drain(timeout):
                drained.append(name)
            return drain
        asm = ModuleAssembler()
        asm.register(ModuleSpec("base", stop=lambda: stop_order.append("base"), drain=make_drain("base")))
        asm.register(ModuleSpec("top", deps=["base"], stop=lambda: stop_order.append("top"), drain=make_drain("top")))
        asm.start_all()
        stopped = asm.stop_all()
        self.assertEqual(len(stopped), 2)
        # stop 逆序（top 先、base 后）
        self.assertEqual(stop_order, ["top", "base"], "逆依赖序停止")
        # drain 在 stop 之前
        self.assertIn("top", drained)
        self.assertIn("base", drained)
        for m in stopped:
            self.assertEqual(m.state, ModuleState.STOPPED)

    def test_stop_failure_marks_broken(self):
        """停止异常 → BROKEN 诊断（绝不伪装为已停止）。"""
        def boom_stop():
            raise RuntimeError("资源释放失败")
        asm = ModuleAssembler()
        asm.register(ModuleSpec("a", stop=boom_stop))
        asm.start_all()
        stopped = asm.stop_all()
        self.assertEqual(len(stopped), 0)
        self.assertEqual(asm.get("a").state, ModuleState.BROKEN)
        self.assertIn("资源释放失败", asm.get("a").diagnostic)


class TestCapabilities(unittest.TestCase):
    def test_capability_directory(self):
        """能力目录：全部 READY 模块的 provides 合并。"""
        asm = ModuleAssembler()
        asm.register(ModuleSpec("model_chat", kind="model", provides=["chat"]))
        asm.register(ModuleSpec("model_img", kind="model", provides=["image"]))
        asm.register(ModuleSpec("tool_doc", kind="tool", provides=["doc", "pdf"]))
        asm.start_all()
        caps = asm.capabilities()
        self.assertEqual(sorted(caps), ["chat", "doc", "image", "pdf"])


class TestNineKinds(unittest.TestCase):
    def test_all_nine_module_kinds(self):
        """用户九大类（模型/工具/技能/会话/沙箱/存储/循环/调度/UI）都能声明并装配。"""
        kinds = ["model", "tool", "skill", "session", "sandbox", "storage", "loop", "sched", "ui"]
        asm = ModuleAssembler()
        for i, kind in enumerate(kinds):
            asm.register(ModuleSpec(f"mod_{kind}", kind=kind))
        started = asm.start_all()
        self.assertEqual(len(started), 9)
        self.assertEqual(len(asm.ready_modules()), 9)


if __name__ == "__main__":
    unittest.main()
