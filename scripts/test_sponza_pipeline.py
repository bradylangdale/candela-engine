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




class AttributeClusterTest(unittest.TestCase):
    def _attrs(self, pos, uv, nrm):
        return {
            "POSITION": (pos, 5126, "VEC3"),
            "TEXCOORD_0": (uv, 5126, "VEC2"),
            "NORMAL": (nrm, 5126, "VEC3"),
        }

    def test_uv_seam_never_merges(self):
        # Two coincident vertices on opposite sides of a UV seam, plus
        # filler so clustering actually runs. Position-only clustering
        # merged the seam pair and smeared the texture (#428).
        rng = np.random.default_rng(2)
        pos = np.vstack([[0., 0, 0], [0., 0, 0],
                         rng.normal(size=(400, 3))]).astype(np.float32)
        uv = np.vstack([[0., 0], [5., 5],
                        rng.normal(size=(400, 2)) * 0.01]).astype(np.float32)
        nrm = np.tile([0., 0, 1], (402, 1)).astype(np.float32)
        idx = np.arange(402).reshape(-1, 3).astype(np.uint32)
        merged, new_idx, stats = sp.cluster_primitive(
            pos, idx, 50, self._attrs(pos, uv, nrm))
        kept_uv = merged["TEXCOORD_0"][0]
        # Both seam UVs survive (as group means near 0 and near 5).
        self.assertTrue((np.abs(kept_uv).max(axis=1) < 0.5).any())
        self.assertTrue((kept_uv > 4.0).all(axis=1).any())

    def test_uv_error_bounded_and_averaged(self):
        # Planar grid, UV = position: merged UV must stay close to every
        # member (bounded), not snap to a representative.
        xs, ys = np.meshgrid(np.linspace(0, 4, 60), np.linspace(0, 4, 60))
        pos = np.stack([xs.ravel(), ys.ravel(), np.zeros(xs.size)], 1).astype(np.float32)
        uv = pos[:, :2].copy()
        nrm = np.tile([0., 0, 1], (len(pos), 1)).astype(np.float32)
        idx = np.arange((len(pos) - 2) // 3 * 3).reshape(-1, 3).astype(np.uint32)
        merged, new_idx, stats = sp.cluster_primitive(
            pos, idx, 300, self._attrs(pos, uv, nrm))
        self.assertLess(len(merged["POSITION"][0]), len(pos))
        self.assertLess(stats["uv_err_p95"], 0.25)
        # UVs are group means; positions are medoid members (real surface
        # vertices, so sparse-triangle tiling/winding cannot invert).
        # On this plane both stay within the UV error bound of each other.
        delta = np.linalg.norm(
            merged["POSITION"][0][:, :2] - merged["TEXCOORD_0"][0], axis=1)
        self.assertLess(float(np.percentile(delta, 95)), 0.25)

if __name__ == "__main__":
    unittest.main()
