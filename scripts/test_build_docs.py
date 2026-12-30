import importlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
bd = importlib.import_module("scripts.build-docs")

import tempfile
import unittest


class TestBuildDocs(unittest.TestCase):
    def test_demo_sources_exist(self):
        for src, _dest, *_ in bd.DEMOS:
            self.assertTrue((bd.ROOT / src).exists(), f"missing demo source {src}")

    def test_parse_api_covers_packages(self):
        api = bd.parse_api()
        self.assertIn("packages/engine/src/index.ts", api)
        self.assertIn("packages/physics/src/index.ts", api)
        self.assertIn("packages/python-bridge/src/index.ts", api)
        flat = [(k, n) for entries in api.values() for k, n, _ in entries]
        self.assertIn(("const", "ENGINE_VERSION"), flat)
        self.assertIn(("class", "OrbitCamera"), flat)
        self.assertIn(("class", "PhysicsWorld"), flat)
        self.assertIn(("const", "PYTHON_MODULE"), flat)
        self.assertNotIn(("interface", "OrbitCameraTest"), flat)
        self.assertFalse(any(n.endswith("Test") for _, n in flat))

    def test_every_export_has_jsdoc_summary(self):
        self.assertEqual(bd.api_jsdoc_gaps(), [])

    def test_full_build_validates(self):
        # Same filesystem as apps/docs: Astro prerender rename()
        # fails EXDEV across devices (see build-docs --check).
        with tempfile.TemporaryDirectory(dir=bd.ROOT) as d:
            rc = bd.main(["--out", d])
            self.assertEqual(rc, 0)
            self.assertTrue((Path(d) / "demos/smoke/index.html").exists())
            self.assertTrue((Path(d) / "reference").is_dir())
            # #267 landing siblings + live embed mounts.
            for name in ("engine.js", "physics.js",
                         "vendor/rapier3d/rapier.js"):
                self.assertTrue((Path(d) / name).exists(),
                                f"landing sibling missing: {name}")
            index_text = (Path(d) / "index.html").read_text()
            for marker in ("data-candela-hero", "data-candela-python",
                           "data-candela-typescript",
                           "data-candela-atrium",
                           "One candle. Every bounce."):
                self.assertIn(marker, index_text)
            self.assertEqual(bd.validate_site(Path(d)), [])

    def test_shared_js_sibling_and_error_handler(self):
        # #190: every built demo whose source imports './shared.js' gets
        # a sibling shared.js (plain static hosting resolves nothing),
        # and every built demo gets a non-module error handler so a
        # module-load failure surfaces in #out instead of "running…".
        import re

        # Same filesystem as apps/docs: Astro prerender rename()
        # fails EXDEV across devices (see build-docs --check).
        with tempfile.TemporaryDirectory(dir=bd.ROOT) as d:
            rc = bd.main(["--out", d])
            self.assertEqual(rc, 0)
            for src, dest, *_ in bd.DEMOS:
                built = Path(d) / dest
                self.assertTrue(built.exists(), f"missing built demo {dest}")
                text = built.read_text()
                if re.search(r"""from\s+['"]\./shared\.js['"]""", (bd.ROOT / src).read_text()):
                    self.assertTrue(
                        (built.parent / "shared.js").exists(),
                        f"{dest} imports ./shared.js but no sibling copy",
                    )
                self.assertIn("window.__candelaInitError", text, f"{dest} lacks error handler")


if __name__ == "__main__":
    unittest.main()
