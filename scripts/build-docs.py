#!/usr/bin/env python3
"""Build the candela-engine docs site (#78: Astro Starlight + TypeDoc).

The site itself is built by `pnpm --filter @candela/docs build` (Astro
Starlight, docs/*.md synced by apps/docs/sync-content.mjs, API reference
generated from packages/*/src/*.ts by starlight-typedoc). This script
orchestrates that build, themes the demo/spike pages, copies the
landing engine/physics siblings (#267), and validates:

1. Every internal href in every built HTML file resolves to a file in the
   output tree (with the /candela-engine base applied).
2. Every demo/spike source exists and lands in the output tree.
3. The API reference actually contains the package exports.
4. Every export in packages/*/src/*.ts carries a JSDoc summary (TypeDoc
   renders nothing useful without one — the old shallow api.html bug).

Usage: python3 scripts/build-docs.py [--out DIR] [--check]
  --check  build into a temp dir and report; exit non-zero on any failure.
"""

from __future__ import annotations

import argparse
import html.parser
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Pages base follows repo name (#266, renamed 2026-12-29); keep in
# sync with astro.config.mjs base + sync-content.mjs.
BASE = "/candela-engine"

# (source, destination, title, description, issue)
DEMOS = [
    ("apps/web/demo.html", "demos/smoke/index.html",
     "M1 smoke demo",
     "PBR box + glTF quad, orbit camera, forward+ plan, HDR env — the product-verification page (#46).",
     "#46"),
    ("spikes/m0/index.html", "demos/m0/capabilities.html",
     "M0 capabilities",
     "WebGPU/WebGL2, compute, HDR and MSAA detection.",
     "#2"),
    ("spikes/m0/triangle.html", "demos/m0/triangle.html",
     "M0 triangle",
     "Same triangle via raw WebGPU and raw WebGL2.",
     "#3"),
    ("spikes/m0/pyodide.html", "demos/m0/pyodide.html",
     "M0 Pyodide",
     "Real CPython in a Web Worker — the Python scripting proof.",
     "#4"),
    ("spikes/m0/perf.html", "demos/m0/perf.html",
     "M0 frame-time harness",
     "fps, p50/p95/max frame time and JS heap.",
     "#5"),
    ("apps/web/m2-demo.html", "demos/m2/index.html",
     "M2 combined demo",
     "IBL + probes + CSM + SSAO + offline bake on both lanes — the M2 sign-off page (#154).",
     "#154"),
    ("apps/web/m2-ibl-demo.html", "demos/m2/ibl.html",
     "M2 IBL demo",
     "Image-based lighting with the prefiltered mip chain.",
     "#142"),
    ("apps/web/m2-probes-demo.html", "demos/m2/probes.html",
     "M2 light probes demo",
     "SH2 light probes (manual + baked).",
     "#143"),
    ("apps/web/m2-ssao-demo.html", "demos/m2/ssao.html",
     "M2 SSAO demo",
     "Tier 1 screen-space ambient occlusion (WebGPU).",
     "#145"),
    ("apps/web/m2-bake-demo.html", "demos/m2/bake.html",
     "M2 light-bake demo",
     "Offline light bake consumed at runtime.",
     "#146"),
    ("apps/web/physics-demo.html", "demos/m3/index.html",
     "M3 physics demo",
     "Rapier debug draw + physics-driven camera — the M3 gate (#169).",
     "#169"),
    ("apps/web/python-bridge.html", "demos/m4/index.html",
     "M4 Python bridge demo",
     "Pyodide worker + candela module: spawn/move/rotate a box from Python (#176).",
     "#176"),
    ("apps/web/m4-demo.html", "demos/m4/gate.html",
     "M4 demo gate",
     "Physics sandbox + light playground through the Pyodide worker, rendered on the WebGL2 lane (#179).",
     "#179"),
    ("apps/web/tumbling-box-demo.html", "demos/tumbling-box/index.html",
     "Tumbling Box Playground",
     "Tilted box drops, tumbles and settles on the real engine + Rapier physics; sliders and revolute/spring/rope joint modes (#229).",
     "#229"),
    ("apps/web/cornell-box-demo.html", "demos/cornell-box/index.html",
     "Cornell Box GI",
     "Red/green colour bleeding from baked SH2 probe-grid GI over the direct ceiling light; GI on/off toggle (#234).",
     "#234"),
    ("apps/web/m5-demo.html", "demos/m5/index.html",
     "M5 dynamic lighting + Python demo",
     "Editable Python script + Run/Re-run: spawn boxes and orbit the light from Python (#202).",
     "#202"),
    ("apps/web/sponza-demo.html", "demos/sponza/index.html",
     "Sponza: dynamic GI + physics",
     "Intel Sponza CC-BY derivative rendered by the engine submission layer: dynamic GI from the shared proxy set, physics crates + joint contraption, staged loading (#265). Asset staged from the pinned sponza-derivative-v1 release at build time (#302).",
     "#265"),
    ("apps/web/merged-demo.html", "demos/merged/index.html",
     "Merged shading proof",
     "8-cell toggle matrix (GI x shadow/key x albedo) on both lanes, asserted by scripts/merged-check.mjs (#262).",
     "#262"),
    ("apps/web/texture-demo.html", "demos/texture/index.html",
     "Texture submission proof",
     "Checker baseColor reads differently on opposite squares plus a spread of presented colours on both lanes, asserted by scripts/texture-check.mjs (#260).",
     "#260"),
]

EXPORT_RE = re.compile(
    r"^export\s+(?:declare\s+)?(?:abstract\s+)?(interface|type|class|function|const|let|var|enum|namespace)\s+([A-Za-z_$][\w$]*)"
)


def jsdoc_summary(lines, i):
    """First prose line of the /** ... */ block directly above lines[i], else ''."""
    j = i - 1
    if j < 0:
        return ""
    s = lines[j].strip()
    if s.startswith("/**"):
        # single-line block: text between /** and */
        inner = s[3:]
        if inner.rstrip().endswith("*/"):
            return inner[:-2].strip()
        return ""
    if s.endswith("*/"):
        k = j
        while k >= 0 and "/**" not in lines[k]:
            k -= 1
        if k < 0:
            return ""
        # first prose line inside the block
        for m in range(k + 1, j + 1):
            t = lines[m].strip()
            if t.startswith("*"):
                t = t[1:].strip()
            if t and not t.endswith("*/"):
                return t
        return ""
    return ""


def parse_api():
    """{path: [(kind, name, summary), ...]} for every export in packages/*/src."""
    out = {}
    for f in sorted((ROOT / "packages").glob("*/src/*.ts")):
        if f.name.endswith(".test.ts") or f.name == "raw.d.ts":
            continue
        lines = f.read_text().splitlines()
        entries = []
        for i, line in enumerate(lines):
            m = EXPORT_RE.match(line)
            if m:
                entries.append((m.group(1), m.group(2), jsdoc_summary(lines, i)))
        out[f.relative_to(ROOT).as_posix()] = entries
    return out


def api_jsdoc_gaps():
    return [
        f"{path}: {kind} {name} has no JSDoc summary"
        for path, entries in sorted(parse_api().items())
        for kind, name, summary in entries
        if not summary
    ]


def copy_pwa_assets(out):
    """#194 (M5-1): copy the PWA shell assets to the site root.

    apps/web/pwa/ is the source of truth; the built site is installable
    (manifest + service worker + maskable icons) without touching demo
    sources — the manifest link and SW registration are injected per demo
    in theme_demos(). Returns problem strings."""
    src = ROOT / "apps" / "web" / "pwa"
    problems = []
    for name in ("manifest.webmanifest", "sw.js"):
        if not (src / name).exists():
            problems.append(f"PWA asset missing: apps/web/pwa/{name}")
        else:
            shutil.copyfile(src / name, out / name)
    icons = src / "icons"
    if not icons.is_dir():
        problems.append("PWA icons missing: apps/web/pwa/icons (run scripts/gen-pwa-icons.py)")
    else:
        for png in sorted(icons.glob("icon-*.png")):
            (out / "icons").mkdir(exist_ok=True)
            shutil.copyfile(png, out / "icons" / png.name)
    return problems


def pwa_head_snippet(prefix):
    """Manifest link + service-worker registration + deferred install prompt.

    Classic (non-module) script in <head>: runs before the deferred module
    scripts, so the SW is registered before first paint and
    beforeinstallprompt is captured even if it fires early. Exposes
    window.__candelaPwa {registered, deferredPrompt, install()} for the
    headless proof in scripts/pwa-check.mjs; Pyodide stays lazy-loaded —
    nothing here imports the Python bundle."""
    return (
        f'<link rel="manifest" href="{prefix}manifest.webmanifest">\n'
        "<script>\n"
        "window.__candelaPwa = { registered: false, deferredPrompt: null };\n"
        "if ('serviceWorker' in navigator) {\n"
        f"  navigator.serviceWorker.register('{prefix}sw.js').then(function () {{\n"
        "    window.__candelaPwa.registered = true;\n"
        "  }).catch(function (e) { window.__candelaPwa.error = String(e); });\n"
        "}\n"
        "window.addEventListener('beforeinstallprompt', function (e) {\n"
        "  e.preventDefault();\n"
        "  window.__candelaPwa.deferredPrompt = e;\n"
        "});\n"
        "window.__candelaPwa.install = function () {\n"
        "  var p = window.__candelaPwa.deferredPrompt;\n"
        "  if (!p) return false;\n"
        "  p.prompt();\n"
        "  return true;\n"
        "};\n"
        "</script>\n"
    )



def copy_landing_assets(out):
    """#267: homepage live embeds import the real engine artifacts as
    siblings of the built index.html (landing-runtime.js resolves
    engine.js/physics.js against the page URL, so no base path is
    hardcoded). physics.js imports ./vendor/rapier3d/rapier.js, so
    the vendor tree rides along. Returns problem strings."""
    problems = []
    for name in ("engine.js", "physics.js"):
        src = ROOT / "apps/web" / name
        if not src.exists():
            problems.append(f"landing sibling missing: apps/web/{name}")
        else:
            shutil.copyfile(src, out / name)
    vendor_src = ROOT / "apps/web/vendor"
    if not vendor_src.exists():
        problems.append("landing sibling missing: apps/web/vendor")
    else:
        shutil.copytree(vendor_src, out / "vendor", dirs_exist_ok=True)
    return problems


def stage_sponza_asset():
    """#302: stage the pinned sponza-derivative-v1 release into
    apps/web/sponza/ (gitignored, 135 MB) so theme_demos() can copy it
    next to the themed Sponza page. Idempotent — skip when already
    staged (same staging as scripts/sponza-check.mjs). Deploy and CI
    both run build-docs, so staging here delivers the asset on Pages
    without a runtime fetch. Returns problem strings."""
    import urllib.request
    import zipfile

    dst = ROOT / "apps" / "web" / "sponza"
    if (dst / "sponza-derivative.gltf").exists():
        return []
    url = ("https://github.com/bradylangdale/candela-engine/releases/"
           "download/sponza-derivative-v1/sponza-derivative.zip")
    try:
        dst.mkdir(parents=True, exist_ok=True)
        tmp = dst / "_download.zip"
        urllib.request.urlretrieve(url, tmp)
        with zipfile.ZipFile(tmp) as z:
            z.extractall(dst)
        tmp.unlink()
        inner = dst / "sponza"
        if inner.is_dir():
            for p in inner.iterdir():
                p.replace(dst / p.name)
            inner.rmdir()
    except Exception as e:
        return [f"sponza asset staging failed: {e}"]
    if not (dst / "sponza-derivative.gltf").exists():
        return ["sponza asset staging: sponza-derivative.gltf missing after extract"]
    return []


def check_demo_registration():
    """#302: a merged demo is not shipped until it is registered AND
    listed. Every DEMOS entry must appear in apps/docs/demos.md (by
    dest) and README.md (by source), and every demo link in either
    listing must map back to a DEMOS entry — an unregistered or
    unlisted demo fails --check instead of silently missing Pages."""
    problems = []
    demos_md = ROOT / "apps" / "docs" / "demos.md"
    readme = ROOT / "README.md"
    if not demos_md.exists():
        return [f"demo listing missing: {demos_md.relative_to(ROOT)}"]
    if not readme.exists():
        return ["demo listing missing: README.md"]
    md_text = demos_md.read_text()
    readme_text = readme.read_text()
    dests = {dest for _s, dest, _t, _d, _i in DEMOS}
    srcs = {src for src, _d, _t, _desc, _i in DEMOS}
    for src, dest, _t, _d, _i in DEMOS:
        if dest not in md_text:
            problems.append(f"demo unlisted in apps/docs/demos.md: {dest} ({src})")
        if src not in readme_text:
            problems.append(f"demo unlisted in README.md: {src} ({dest})")
    for link in re.findall(r"\]\((\.\./demos/[^)]+)\)", md_text):
        dest = link[len("../"):]
        if dest not in dests:
            problems.append(f"apps/docs/demos.md links unregistered demo: {dest}")
    for link in re.findall(r"\]\(((?:apps/web|spikes)/[^)]+)\)", readme_text):
        if link not in srcs:
            problems.append(f"README.md links unregistered demo: {link}")
    return problems


def theme_demos(out):
    """Copy demo sources verbatim but themed: shared docs CSS + dark default."""
    problems = []
    problems += copy_pwa_assets(out)
    css = (
        "/* Candela demo chrome (#267): true black, JetBrains Mono only,\n"
        "   poster accents, terminal chrome. Injected after each demo's\n"
        "   own <style>, with !important where demo inline styles would\n"
        "   otherwise win. Window contracts (__candela*) untouched. */\n"
        "@import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700;800&display=swap');\n"
        "*{font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace!important;font-style:normal!important}\n"
        "body{font-size:14px;line-height:1.65;margin:0;padding:0 1rem 3rem;background:#000!important;color:#f4f1ff!important}\n"
        "main{max-width:960px;margin:0 auto}\n"
        "h1{font-size:1.5625rem;line-height:1.2;letter-spacing:.01em}\n"
        "h1::before{content:'$ ';color:#b83a6e}\n"
        "a{color:#8ea2ff}a:hover{color:#f2a7c3}\n"
        "code{color:#f2a7c3}\n"
        "pre{background:#000000!important;color:#f4f1ff!important;border:1px solid #332a63;border-left:3px solid #b83a6e;padding:1rem;border-radius:0;white-space:pre-wrap;word-break:break-word}\n"
        "canvas{width:960px;max-width:100%;height:auto;background:#000!important;display:block;margin:1rem 0;border:1px solid #332a63!important;border-radius:0!important;touch-action:none}\n"
        "button{font-weight:700;padding:.6rem 1.1rem;border-radius:0!important;border:1px solid #8ea2ff!important;background:#000!important;color:#8ea2ff!important;cursor:pointer;min-height:44px}\n"
        "button[aria-pressed='true']{background:#b83a6e!important;border-color:#b83a6e!important;color:#fff!important}\n"
        "button:disabled{opacity:.5;cursor:wait}\n"
        "textarea{background:#000000!important;color:#f4f1ff!important;border:1px solid #332a63!important;border-radius:0!important}\n"
        "input[type=range]{accent-color:#b83a6e}\n"
        "#readout,#status{background:#000000!important;color:#b9b3d9!important;border:1px solid #332a63;border-radius:0!important;padding:.6rem .8rem}\n"
        ".candela-demo-titlebar{display:flex;align-items:center;gap:.45rem;max-width:960px;margin:0 auto;padding:.45rem .75rem;background:#000000;border:1px solid #332a63;border-top:0;color:#b9b3d9;font-size:.75rem}\n"
        ".candela-demo-titlebar .dot{width:11px;height:11px;border-radius:50%;flex:none}\n"
        ".candela-demo-titlebar .dot-r{background:#e63a4e}.candela-demo-titlebar .dot-y{background:#f2a7c3}.candela-demo-titlebar .dot-g{background:#b83a6e}\n"
        "body::after{content:'[candela] 0:demo* 1:demos 2:reference    \"One candle. Every bounce.\"' ;position:fixed;left:0;right:0;bottom:0;z-index:60;padding:.3rem .75rem;background:#000000;border-top:1px solid #8ea2ff;color:#8ea2ff;font-size:.75rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}\n"
        "@media (prefers-reduced-motion: reduce){*{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}\n"
    )
    (out / "docs-theme.css").write_text(css)
    for src, dest, _title, _desc, _issue in DEMOS:
        spath = ROOT / src
        if not spath.exists():
            problems.append(f"demo source missing: {src}")
            continue
        text = spath.read_text()
        if "</head>" not in text:
            problems.append(f"demo source has no </head>: {src}")
            continue
        depth = dest.count("/")  # parent dirs to climb from dest to site root
        prefix = "../" * depth
        text = text.replace("</head>", f'<link rel="stylesheet" href="{prefix}docs-theme.css">{pwa_head_snippet(prefix)}</head>', 1)
        # Terminal titlebar chrome (#267): window controls + plain demo path.
        # Pure presentation; demo contracts and #out are untouched.
        if "<body>" in text and "candela-demo-titlebar" not in text:
            titlebar = (
                '<div class="candela-demo-titlebar" aria-hidden="true">'
                '<span class="dot dot-r"></span>'
                '<span class="dot dot-y"></span>'
                '<span class="dot dot-g"></span>'
                f'<span class="path">{dest}</span></div>'
            )
            text = text.replace("<body>", "<body>" + titlebar, 1)
        # Non-module error handler (#190): a classic <script> before the
        # module script, so a module-load failure (missing sibling asset,
        # 404, syntax error) surfaces in #out instead of hanging on
        # "running…". Module scripts are deferred, so this runs first.
        if '<pre id="out">running' in text and 'window.__candelaInitError' not in text:
            handler = (
                "<script>\n"
                "window.addEventListener('error', function (e) {\n"
                "  var o = document.querySelector('#out');\n"
                "  if (o && o.textContent.indexOf('running') === 0) {\n"
                "    o.textContent = 'ERROR: ' + (e.message || e.type || 'load error')\n"
                "      + ' @ ' + (e.filename || '') + ':' + (e.lineno || '');\n"
                "  }\n"
                "  window.__candelaInitError = String(e.message || e.type || 'load error');\n"
                "}, true);\n"
                "window.addEventListener('unhandledrejection', function (e) {\n"
                "  var o = document.querySelector('#out');\n"
                "  if (o && o.textContent.indexOf('running') === 0) {\n"
                "    o.textContent = 'ERROR: unhandled rejection: ' + String(e.reason && (e.reason.message || e.reason));\n"
                "  }\n"
                "  window.__candelaInitError = String(e.reason && (e.reason.message || e.reason));\n"
                "});\n"
                "</script>\n"
            )
            text = text.replace('<script type="module">', handler + '<script type="module">', 1)
        dpath = out / dest
        dpath.parent.mkdir(parents=True, exist_ok=True)
        dpath.write_text(text)
        # demo.html fetches suzanne.gltf (sibling fallback) when served
        # from the themed copy — copy the fixture next to it so the
        # loader resolves there too, not only from the repo root.
        if src == "apps/web/sponza-demo.html":
            # Sponza fetches 'sponza/sponza-derivative.gltf' relative to
            # its own dir — copy the staged release tree alongside the
            # themed copy (stage_sponza_asset() runs first in main()).
            staged = ROOT / "apps" / "web" / "sponza"
            if (staged / "sponza-derivative.gltf").exists():
                shutil.copytree(staged, dpath.parent / "sponza",
                                dirs_exist_ok=True)
            else:
                problems.append("sponza asset not staged: "
                                 "apps/web/sponza/sponza-derivative.gltf "
                                 "missing (run stage_sponza_asset)")
        if src == "apps/web/demo.html":
            for fixture_name in ("suzanne.gltf", "Suzanne.bin"):
                src_fixture = ROOT / "packages/engine/fixtures" / fixture_name
                if src_fixture.exists():
                    shutil.copyfile(src_fixture, dpath.parent / fixture_name)
        # Generic sibling rule (#190): any demo importing './shared.js'
        # gets apps/web/shared.js copied next to the themed copy —
        # plain static hosting resolves nothing, so per-demo special
        # cases silently 404'd the smoke demo (#46) the same way
        # #187 did for physics. Import presence drives the copy.
        for sibling in ("shared.js", "engine.js", "physics.js"):
            if re.search(rf"""['"]\./{re.escape(sibling)}['"]""", text):
                asset = ROOT / "apps/web" / sibling
                if asset.exists():
                    shutil.copyfile(asset, dpath.parent / sibling)
                else:
                    problems.append(f"demo imports ./{sibling} but apps/web/{sibling} missing: {src}")
        if src.startswith("apps/web/m2-"):
            # M2 demos fetch 'data/m2-bake.json' relative to their own
            # dir — copy it alongside the themed copy.
            bake = ROOT / "apps/web/data/m2-bake.json"
            if bake.exists():
                (dpath.parent / "data").mkdir(exist_ok=True)
                shutil.copyfile(bake, dpath.parent / "data" / "m2-bake.json")
        if src == "apps/web/m4-demo.html":
            # gate page fetches sibling .py files relative to its own dir —
            # copy both examples alongside the themed copy.
            for py_name in ("physics-sandbox.py", "light-playground.py"):
                src_py = ROOT / "examples" / py_name
                if src_py.exists():
                    shutil.copyfile(src_py, dpath.parent / py_name)
        if src == "apps/web/physics-demo.html" or "./physics.js" in text:
            # physics-demo imports './vendor/rapier3d/rapier.js'
            # relative to its own dir — copy the vendor tree alongside
            # the themed copy.
            vendor_src = ROOT / "apps/web/vendor"
            if vendor_src.exists():
                shutil.copytree(vendor_src, dpath.parent / "vendor", dirs_exist_ok=True)
    return problems


class HrefParser(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k == "href" and v:
                self.hrefs.append(v)


def resolve_href(page_path, href, out):
    """Resolve an href against the output tree; return a Path or None if external."""
    if href.startswith(("http://", "https://", "mailto:", "#", "data:")):
        return None
    target = href.split("#", 1)[0].split("?", 1)[0]
    if not target:
        return None
    if target.startswith("/"):
        # base-prefixed absolute: strip the base and root at the output dir
        if target.startswith(BASE + "/"):
            rel = target[len(BASE) + 1:]
        elif target == BASE or target == BASE + "/":
            rel = ""
        else:
            rel = target.lstrip("/")
    else:
        rel = str(Path(page_path).parent / target)
    p = Path(os.path.normpath(rel)) if rel else Path(".")
    candidate = out / p
    if candidate.is_dir():
        candidate = candidate / "index.html"
    return candidate


def validate_site(out):
    """Every internal href resolves; every demo landed; reference covers exports."""
    problems = []
    for html_file in sorted(out.rglob("*.html")):
        parser = HrefParser()
        try:
            parser.feed(html_file.read_text())
        except Exception as e:
            problems.append(f"{html_file.relative_to(out)}: parse error {e}")
            continue
        for href in parser.hrefs:
            resolved = resolve_href(html_file, href, out)
            if resolved is not None and not resolved.exists():
                problems.append(
                    f"{html_file.relative_to(out)}: href {href!r} -> missing {resolved.relative_to(out)}"
                )
    for _src, dest, _t, _d, _i in DEMOS:
        if not (out / dest).exists():
            problems.append(f"demo missing from output: {dest}")
    # #267 landing: engine/physics siblings + live embed mounts.
    for name in ("engine.js", "physics.js", "vendor/rapier3d/rapier.js"):
        if not (out / name).exists():
            problems.append(f"landing sibling missing from output: {name}")
    index = out / "index.html"
    if not index.exists():
        problems.append("landing index.html missing from output")
    else:
        index_text = index.read_text(errors="ignore")
        for marker in ("data-candela-hero", "data-candela-python",
                       "data-candela-typescript", "data-candela-atrium",
                       "One candle. Every bounce."):
            if marker not in index_text:
                problems.append(f"landing index.html missing {marker!r}")
    ref_pages = list((out / "reference").rglob("*.html")) if (out / "reference").is_dir() else []
    if not ref_pages:
        problems.append("no reference/ pages built")
    else:
        blob = "".join(p.read_text(errors="ignore") for p in ref_pages)
        for needle in ("ENGINE_VERSION", "OrbitCamera", "PhysicsWorld", "PYTHON_MODULE"):
            if needle not in blob:
                problems.append(f"API reference missing export {needle}")
    return problems


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the candela-engine docs site.")
    ap.add_argument("--out", default="_site", help="output directory (default: _site)")
    ap.add_argument("--check", action="store_true", help="build to a temp dir and validate")
    args = ap.parse_args(argv)

    if args.check:
        # Keep the check dir on the same filesystem as apps/docs: in the
        # docker CI job /tmp is a separate mount from the /work bind, and
        # Astro's prerender asset rename() then fails with EXDEV.
        out = Path(tempfile.mkdtemp(prefix="candela-docs-", dir=ROOT))
    else:
        out = ROOT / args.out
        if out.exists():
            shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "DOCS_OUT": str(out)}
    result = subprocess.run(
        ["pnpm", "--filter", "@candela/docs", "build"],
        cwd=ROOT, env=env, capture_output=True, text=True,
    )
    if result.returncode != 0:
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        print("astro build failed", file=sys.stderr)
        return 1

    problems = []
    problems += stage_sponza_asset()
    problems += copy_landing_assets(out)
    problems += theme_demos(out)
    problems += validate_site(out)
    problems += check_demo_registration()
    problems += api_jsdoc_gaps()

    pages = len(list(out.rglob("*.html")))
    print(f"built {pages} pages + {len(DEMOS)} demos -> {out}" + (" (check)" if args.check else ""))
    if problems:
        for p in problems:
            print(f"  ! {p}")
        return 1

    if not args.check:
        import json
        (out / "site.json").write_text(json.dumps({
            "site": "https://bradylangdale.github.io/candela-engine/",
            "builtAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
            "pages": pages,
        }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
