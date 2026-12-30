import os
import subprocess
import sys
import unittest
from pathlib import Path


class TestMediaAssetsLazy(unittest.TestCase):
    def test_import_does_not_load_pillow(self):
        package_root = Path(__file__).resolve().parents[1]
        env = os.environ.copy()
        env["PYTHONPATH"] = str(package_root) + os.pathsep + env.get("PYTHONPATH", "")
        code = (
            "import sys; import owlagent_engine.mediaassets; "
            "print(any(name == 'PIL' or name.startswith('PIL.') for name in sys.modules))"
        )
        result = subprocess.run(
            [sys.executable, "-c", code],
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.stdout.strip(), "False")


if __name__ == "__main__":
    unittest.main()
