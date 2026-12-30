"""Optional content must not be required to start the public edition."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from owlagent_engine import showcase


class DistributionTests(unittest.TestCase):
    def test_no_templates_is_a_normal_install(self):
        with TemporaryDirectory() as temp, patch.object(showcase, "PLUGIN_ROOT", Path(temp)), \
                patch.object(showcase, "_VARIANTS", None):
            self.assertEqual(json.loads(showcase.tool_showcase_promo({"action": "list"})), {"templates": []})
            msg = showcase.tool_showcase_promo({"action": "check"})
            self.assertIn("模板", msg)
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_template_labels_are_data_and_cache_is_read_only(self):
        with TemporaryDirectory() as temp, patch.object(showcase, "PLUGIN_ROOT", Path(temp)), \
                patch.object(showcase, "_VARIANTS", None):
            variants = Path(temp) / "variants"
            variants.mkdir()
            (variants / "example.json").write_text(json.dumps({"title": "标题 / Example", "lang": "en"}), encoding="utf-8")
            first = showcase.template_list()
            self.assertEqual(first[0]["title"], "标题 / Example")
            first[0]["title"] = "changed"
            self.assertEqual(showcase.template_list()[0]["title"], "标题 / Example")


if __name__ == "__main__":
    unittest.main()
