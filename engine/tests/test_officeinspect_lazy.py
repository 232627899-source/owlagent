import importlib
import sys
import unittest


class TestOfficeInspectLazy(unittest.TestCase):
    def test_lightweight_spec_does_not_load_renderer(self):
        for name in ("owlagent_engine.officeinspect", "owlagent_engine.office_quality"):
            sys.modules.pop(name, None)
        spec = importlib.import_module("owlagent_engine.officeinspect_spec")
        self.assertIn("parameters", spec.INSPECT_DOCUMENT_SPEC)
        self.assertNotIn("owlagent_engine.office_quality", sys.modules)

    def test_tools_registry_keeps_lazy_execute_wrapper(self):
        from owlagent_engine import tools

        self.assertIn("execute", tools.TOOLS["inspect_document"])
        self.assertEqual(tools.TOOLS["inspect_document"]["gated"], "fs_read")


if __name__ == "__main__":
    unittest.main()
