#!/usr/bin/env python3
"""#263: Intel New Sponza (CC-BY 4.0) -> web derivative pipeline.

Fetches the Intel "Sponza Base Scene" glTF package, verifies it, decimates
per-primitive by numpy vertex clustering, resizes textures, and emits a
self-contained glTF + .bin + manifest.json. Khronos/CRYENGINE Sponza is
never used as input, committed, or hosted.

Usage:
  python3 scripts/sponza-pipeline.py --fetch --decimate --resize
      --workdir scratch/sponza --outdir assets/sponza
      [--tri-budget 500000] [--tex-max 1024]
The downloaded zip / extracted source stay in --workdir (never committed);
the derivative goes to --outdir. Re-running reproduces the same output
hash: clustering is deterministic (first-occurrence representatives).
"""
import argparse, hashlib, io, json, shutil, struct, subprocess, sys, tempfile, urllib.request, zipfile
from pathlib import Path

import numpy as np

SOURCE_URL = "https://cdrdv2.intel.com/v1/dl/getContent/830833"
GLTF_NAME = "NewSponza_Main_glTF_003.gltf"
BIN_NAME = "NewSponza_Main_glTF_003.bin"
ATTRIBUTION = (
    "Intel Sponza (2022), Intel Corporation, CC BY 4.0 — "
    "https://www.intel.com/content/www/us/en/developer/topic-technology/"
    "graphics-research/samples.html. Scene commissioned by Frank Meinl, "
    "sponsored by Anton Kaplanyan. For personal use and educational use. "
    "Limited commercial use for marketing and print purposes. "
    "Derivative: meshoptimizer attribute-aware simplification (UV/normal-weighted QEM) + texture resize; geometry, "
    "materials and textures otherwise unmodified."
)
FALLBACK = (
    "McGuire's Sponza (CC-BY-3.0) is the documented fallback; assets are "
    "never mixed with the Intel derivative."
)

def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def fetch_zip(url, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".part")
    with urllib.request.urlopen(url) as r, open(tmp, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    tmp.replace(dest)
    return sha256_file(dest)

def extract_source(zip_path, workdir):
    src = workdir / "source"
    if src.exists():
        shutil.rmtree(src)
    src.mkdir(parents=True)
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            n = info.filename
            if n.endswith((GLTF_NAME, BIN_NAME, "credits_license.txt")) or \
               n.startswith("main_sponza/textures/") and n.endswith(".png"):
                data = z.read(info)
                rel = Path(n).name if not n.startswith("main_sponza/textures/") else Path("textures") / Path(n).name
                (src / rel).parent.mkdir(parents=True, exist_ok=True)
                (src / rel).write_bytes(data)
    return src

def read_accessor(gltf, data, idx):
    """Return (np.ndarray, componentType, type) for a non-interleaved accessor."""
    acc = gltf["accessors"][idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    fmt = {5126: "f4", 5123: "u2", 5125: "u4", 5121: "u1"}[acc["componentType"]]
    ncomp = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    stride = bv.get("byteStride", np.dtype(fmt).itemsize * ncomp)
    arr = np.frombuffer(data, dtype=np.dtype(fmt), count=acc["count"] * ncomp,
                        offset=off)
    if stride != np.dtype(fmt).itemsize * ncomp:
        arr = arr.reshape(-1, ncomp)  # tightly packed case only below
        # strided: read manually via reshape of full view
        raw = np.frombuffer(data, dtype=np.uint8, count=bv["byteLength"],
                            offset=bv.get("byteOffset", 0))
        out = np.empty((acc["count"], ncomp), dtype=np.dtype(fmt))
        for i in range(acc["count"]):
            out[i] = np.frombuffer(raw, dtype=np.dtype(fmt), count=ncomp,
                                   offset=acc.get("byteOffset", 0) + i * stride)
        return out.reshape(-1), acc["componentType"], acc["type"]
    return arr.reshape(-1, ncomp) if ncomp > 1 else arr, acc["componentType"], acc["type"]



def _compact(attrs, indices):
    """Drop unreferenced vertices, remap indices. Attributes of kept
    vertices are the original values (meshoptimizer collapses edges to
    existing vertices), so UVs/normals stay exact at kept vertices."""
    used = np.unique(indices)
    remap = np.full(max(int(indices.max()) + 1, 1), -1, np.int64)
    remap[used] = np.arange(len(used))
    return ({k: (v[0][used], v[1], v[2]) for k, v in attrs.items()},
            remap[indices].astype(np.uint32))


def decimate(gltf, data, tri_budget, preserve_tris=1000):
    """Return (meshes, stats). Clustered primitives go through
    meshoptimizer simplifyWithAttributes (scripts/sponza-decimate.mjs):
    QEM edge collapse where TEXCOORD_0/TEXCOORD_1/normal/tangent error
    is weighted into the collapse cost, so UV seams and hard normals
    resist collapse and sparse surfaces keep their area. Preserved
    primitives (<= preserve_tris tris, or BLEND material) keep all
    their vertices."""
    total = sum(gltf["accessors"][p["indices"]]["count"] // 3
                for m in gltf["meshes"] for p in m["primitives"] if "indices" in p)
    scale = max(0.02, min(1.0, tri_budget / max(1, total)))
    meshes, stats, jobs = [], [], []
    for mi, mesh in enumerate(gltf["meshes"]):
        prims = []
        for p in mesh.get("primitives", []):
            attrs = {name: read_accessor(gltf, data, aidx)
                     for name, aidx in p.get("attributes", {}).items()}
            idx = (read_accessor(gltf, data, p["indices"])[0].reshape(-1)
                   .astype(np.uint32)) if "indices" in p else None
            ntris = len(idx) // 3 if idx is not None else 0
            mat = p.get("material")
            blend = mat is not None and gltf["materials"][mat].get("alphaMode") == "BLEND"
            prim = {"attrs": attrs, "indices": idx, "material": mat}
            prims.append(prim)
            if idx is None or "POSITION" not in attrs or ntris <= preserve_tris or blend:
                stats.append((mesh.get("name", str(mi)), ntris, ntris, "preserved"))
            else:
                jobs.append((prim, mesh.get("name", str(mi)), ntris))
                stats.append(None)  # filled after simplification
        meshes.append({"name": mesh.get("name", ""), "primitives": prims})
    if jobs:
        meta, blob = [], bytearray()
        for prim, _name, ntris in jobs:
            attrs = prim["attrs"]
            pos = attrs["POSITION"][0].astype(np.float32)
            parts, weights = [], []
            for attr_name, w in (("TEXCOORD_0", 2.0), ("TEXCOORD_1", 2.0),
                                 ("NORMAL", 0.5), ("TANGENT", 0.25)):
                if attr_name in attrs:
                    arr = attrs[attr_name][0].astype(np.float32)
                    if attr_name == "TANGENT":
                        arr = arr[:, :3]
                    parts.append(arr)
                    weights += [w] * arr.shape[1]
            attr = np.hstack(parts).astype(np.float32) if parts else np.zeros((len(pos), 1), np.float32)
            if not weights:
                weights = [0.0]
            idx = prim["indices"]
            # meshoptimizer targetError is RELATIVE to primitive extent:
            # a flat 0.01 lets a 16m arch-wall primitive deviate ~16cm,
            # chording across the concave intrados so arches render
            # inflated/thickened (Brady, #428 collage). Cap absolute
            # deviation at 2cm as well: min(1% relative, 0.02m/extent).
            extent = float((pos.max(0) - pos.min(0)).max()) if len(pos) else 0.0
            target_error = min(0.01, 0.02 / max(extent, 1e-6))
            meta.append({"verts": len(pos), "tris": ntris, "scale": scale,
                         "posOff": len(blob), "attrOff": len(blob) + pos.nbytes,
                         "idxOff": len(blob) + pos.nbytes + attr.nbytes,
                         "attrStride": attr.shape[1], "weights": weights,
                         "targetError": target_error})
            blob += pos.tobytes() + attr.tobytes() + idx.tobytes()
        script = Path(__file__).parent / "sponza-decimate.mjs"
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            (td / "meta.json").write_text(json.dumps(meta))
            (td / "blob.bin").write_bytes(bytes(blob))
            subprocess.run(["node", str(script), str(td / "meta.json"),
                            str(td / "blob.bin"), str(td / "out.bin"),
                            str(td / "out.json")], check=True)
            results = json.loads((td / "out.json").read_text())
            out = np.frombuffer((td / "out.bin").read_bytes(), dtype=np.uint32)
        offset = 0
        stat_i = [i for i, s in enumerate(stats) if s is None]
        for (prim, name, ntris), res, si in zip(jobs, results, stat_i):
            new_idx = out[offset:offset + res["tris"] * 3]
            offset += res["tris"] * 3
            prim["attrs"], prim["indices"] = _compact(prim["attrs"], new_idx)
            stats[si] = (name, ntris, res["tris"],
                         f"meshopt-attr {len(prim['attrs']['POSITION'][0])} verts "
                         f"error={res['error']:.4f}")
    return meshes, stats

def build_output(gltf, meshes, outdir, tex_map, tex_map_images=None):
    """Write .bin/.gltf from decimated primitive arrays. Returns counts dict."""
    buf = bytearray(); accessors = []; bufferViews = []
    def add(arr, ct, typ):
        raw = np.ascontiguousarray(arr).tobytes()
        pad = (-len(raw)) % 4
        off = len(buf); buf.extend(raw + b"\x00" * pad)
        bufferViews.append({"buffer": 0, "byteOffset": off, "byteLength": len(raw)})
        accessors.append({"bufferView": len(bufferViews) - 1, "count": len(arr),
                          "componentType": ct, "type": typ})
        return len(accessors) - 1
    new_meshes, total_out_tris = [], 0
    for mesh in meshes:
        prims = []
        for p in mesh["primitives"]:
            attrs = {name: add(arr, ct, typ) for name, (arr, ct, typ) in p["attrs"].items()}
            prim = {"attributes": attrs}
            if p["indices"] is not None:
                prim["indices"] = add(p["indices"], 5125, "SCALAR")
                total_out_tris += len(p["indices"]) // 3
            if p["material"] is not None:
                prim["material"] = p["material"]
            prims.append(prim)
        new_meshes.append({"name": mesh.get("name", ""), "primitives": prims})
    out = dict(gltf)
    out.update({"meshes": new_meshes, "accessors": accessors,
                "bufferViews": bufferViews,
                "buffers": [{"uri": "sponza-derivative.bin", "byteLength": len(buf)}],
                "asset": {"version": "2.0", "generator": "scripts/sponza-pipeline.py (#263)"}})
    out.pop("extensions", None)
    if tex_map_images is not None:
        out["images"] = tex_map_images
    (outdir / "sponza-derivative.bin").write_bytes(bytes(buf))
    (outdir / "sponza-derivative.gltf").write_text(json.dumps(out, indent=1))
    return {"tris": total_out_tris}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fetch", action="store_true")
    ap.add_argument("--decimate", action="store_true")
    ap.add_argument("--resize", action="store_true")
    ap.add_argument("--workdir", default="scratch/sponza")
    ap.add_argument("--outdir", default="assets/sponza")
    ap.add_argument("--tri-budget", type=int, default=500000)
    ap.add_argument("--tex-max", type=int, default=1024)
    ap.add_argument("--source-url", default=SOURCE_URL)
    a = ap.parse_args()
    workdir, outdir = Path(a.workdir), Path(a.outdir)
    workdir.mkdir(parents=True, exist_ok=True); outdir.mkdir(parents=True, exist_ok=True)
    log = []
    if a.fetch:
        z = fetch_zip(a.source_url, workdir / "main_sponza.zip")
        log.append(f"fetch: {a.source_url} sha256={z}")
        src = extract_source(workdir / "main_sponza.zip", workdir)
    elif (workdir / "main_sponza.zip").exists():
        src = extract_source(workdir / "main_sponza.zip", workdir)
    else:
        src = workdir / "source"
    gltf = json.loads((src / GLTF_NAME).read_text())
    data = (src / BIN_NAME).read_bytes()
    before = {
        "meshes": len(gltf.get("meshes", [])), "primitives": sum(len(m.get("primitives", [])) for m in gltf["meshes"]),
        "materials": len(gltf.get("materials", [])), "textures": len(gltf.get("textures", [])),
        "images": len(gltf.get("images", [])),
        "tris": sum(gltf["accessors"][p["indices"]]["count"] // 3 for m in gltf["meshes"] for p in m["primitives"] if "indices" in p),
        "alphaModes": {k: sum(1 for m in gltf["materials"] if m.get("alphaMode", "OPAQUE") == k)
                       for k in ("OPAQUE", "BLEND", "MASK")},
    }
    tex_before = sum((src / im["uri"]).stat().st_size for im in gltf.get("images", []) if (src / im["uri"]).exists())
    meshes, stats = decimate(gltf, data, a.tri_budget)
    log.append(f"decimate: budget={a.tri_budget} (before={before['tris']})")
    for name, b, o, how in stats[:8]:
        log.append(f"  {name}: {b} -> {o} tris ({how})")
    if len(stats) > 8:
        log.append(f"  ... {len(stats)-8} more primitives")
    tex_images = None
    if a.resize:
        from PIL import Image
        tex_images = []
        for im in gltf.get("images", []):
            p = src / im["uri"]
            if not p.exists():
                tex_images.append(im); continue
            with Image.open(p) as img:
                if max(img.size) <= a.tex_max:
                    (outdir / "textures").mkdir(exist_ok=True)
                    shutil.copyfile(p, outdir / "textures" / Path(im["uri"]).name)
                    tex_images.append({"uri": f"textures/{Path(im['uri']).name}"})
                    continue
                orig = img.size
                img.thumbnail((a.tex_max, a.tex_max))
                (outdir / "textures").mkdir(exist_ok=True)
                img.save(outdir / "textures" / Path(im["uri"]).name, "PNG")
                tex_images.append({"uri": f"textures/{Path(im['uri']).name}"})
                log.append(f"resize: {im['uri']} {orig} -> max {a.tex_max}")
    counts = build_output(gltf, meshes, outdir, None, tex_images)
    tex_after = sum(f.stat().st_size for f in (outdir / "textures").glob("*.png")) if (outdir / "textures").exists() else 0
    manifest = {
        "source": {"url": a.source_url, "zip_sha256": sha256_file(workdir / "main_sponza.zip") if (workdir / "main_sponza.zip").exists() else None,
                   "license": "CC-BY 4.0", "attribution": ATTRIBUTION, "fallback": FALLBACK},
        "before": before, "after": {**before, "tris": counts["tris"]},
        "textures": {"before_bytes": tex_before, "after_bytes": tex_after, "max_dim": a.tex_max if a.resize else None},
        "output_sha256": {"sponza-derivative.gltf": sha256_file(outdir / "sponza-derivative.gltf"),
                          "sponza-derivative.bin": sha256_file(outdir / "sponza-derivative.bin")},
        "tools": {"python": sys.version.split()[0], "numpy": np.__version__,
                  "PIL": __import__("PIL").__version__ if a.resize else None},
        "transform_log": log,
        "determinism": "meshoptimizer simplifyWithAttributes is deterministic for fixed input/weights; re-run reproduces output hash",
    }
    (outdir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(json.dumps(manifest, indent=2))

if __name__ == "__main__":
    main()
