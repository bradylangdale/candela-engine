import importlib.util, unittest
import numpy as np
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "sp", Path(__file__).parent / "sponza-pipeline.py")
sp = importlib.util.module_from_spec(spec); spec.loader.exec_module(sp)


class ClusterTest(unittest.TestCase):
    def test_reduces_and_bounds(self):
        pos = np.random.default_rng(1).normal(size=(2000, 3)).astype(np.float32)
        idx = np.arange(600).reshape(-1, 3).astype(np.uint32)
        keep, new_idx = sp.cluster_primitive(pos, idx, 100)
        self.assertLess(int(keep.sum()), 2000)
        self.assertTrue((new_idx.reshape(-1) < int(keep.sum())).all())

    def test_small_kept_verbatim(self):
        pos = np.array([[0., 0, 0], [1., 0, 0], [0., 1, 0]], np.float32)
        idx = np.array([[0, 1, 2]], np.uint32)
        keep, new_idx = sp.cluster_primitive(pos, idx, 100)
        self.assertTrue(keep.all())
        self.assertEqual(new_idx.reshape(-1).tolist(), [0, 1, 2])


if __name__ == "__main__":
    unittest.main()
