import importlib.util, unittest
import numpy as np
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "sp", Path(__file__).parent / "sponza-pipeline.py")
sp = importlib.util.module_from_spec(spec); spec.loader.exec_module(sp)


class CompactTest(unittest.TestCase):
    def test_drops_unreferenced_and_remaps(self):
        pos = np.arange(15, dtype=np.float32).reshape(5, 3)
        uv = np.arange(10, dtype=np.float32).reshape(5, 2)
        attrs = {"POSITION": (pos, 5126, "VEC3"),
                 "TEXCOORD_0": (uv, 5126, "VEC2")}
        merged, idx = sp._compact(attrs, np.array([4, 2, 4, 2, 0, 4], np.uint32))
        self.assertEqual(idx.tolist(), [2, 1, 2, 1, 0, 2])
        # Kept attributes are the original vertex values, exact.
        np.testing.assert_array_equal(merged["POSITION"][0], pos[[0, 2, 4]])
        np.testing.assert_array_equal(merged["TEXCOORD_0"][0], uv[[0, 2, 4]])


class DecimateScriptTest(unittest.TestCase):
    def test_meshopt_script_present_and_attribute_aware(self):
        script = (Path(__file__).parent / "sponza-decimate.mjs").read_text()
        self.assertIn("simplifyWithAttributes", script)
        self.assertIn("LockBorder", script)

    def test_absolute_error_cap_present(self):
        # Relative-only targetError inflated large-extent arch prims.
        src = (Path(__file__).parent / "sponza-pipeline.py").read_text()
        self.assertIn("min(0.01, 0.02 / max(extent", src)


if __name__ == "__main__":
    unittest.main()
