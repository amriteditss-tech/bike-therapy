#!/usr/bin/env python3
"""
RIDGELINE GP — offline model library scanner, optimizer and manifest builder.

This is a build-time tool only. The shipped game has no npm dependencies.

What it does
------------
1. `scan`   Walks the local 3D library, including sources stored inside zip
            archives, and catalogs motorcycles, cars and tracks with triangle
            counts, materials and file sizes.
2. `ingest` Produces mobile-friendly GLBs in ./assets/models:
              * textures resized (Lanczos, mip-friendly power-of-two caps)
              * opaque maps converted to compact JPEG, alpha maps kept as PNG
              * geometry compressed with KHR_draco_mesh_compression
            It also extracts the Jerez centerline from the road mesh and writes
            ./vehicles.json.

Usage
-----
    python3 tools/ingest_models.py scan
    python3 tools/ingest_models.py ingest [--only bike,jerez,traffic]
    python3 tools/ingest_models.py all

Requires: Python 3.10+, Pillow (`pkg install python-pillow` on Termux), Node 20+.
The Node helper (tools/optimize_glb.mjs) needs the three small packages listed
in tools/package.json. If they are absent, this script installs them into
tools/.cache/node_modules (git-ignored) or uses INGEST_NODE_MODULES.
"""
from __future__ import annotations

import argparse
import collections
import io
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_LIBRARY = Path("/storage/emulated/0/bike model/model")
DEFAULT_ZIP = Path("/storage/emulated/0/bike model/model.zip")
ASSET_ROOT = ROOT / "assets" / "models"
DATA_ROOT = ROOT / "assets" / "data"
TOOLS_CACHE = ROOT / "tools" / ".cache"

GLB_MAGIC = 0x46546C67
CHUNK_JSON = 0x4E4F534A
CHUNK_BIN = 0x004E4942
VEHICLE_EXTS = {".glb", ".gltf", ".obj", ".fbx"}

# Selection of local library sources that ship with the game. Everything else
# stays in the catalog for later ingestion.
INGEST_TARGETS = [
    {
        "key": "bike",
        "source": "zip:model/bmw-s1000rr-2019/source/8788 7  80884.glb",
        "out": "bikes/bmw-s1000rr-2019.glb",
        "kind": "bike",
        "max_texture": 1024,
        "quality": 82,
    },
    {
        "key": "jerez",
        "source": "motogp_jerez_track.glb",
        "out": "tracks/jerez.glb",
        "kind": "track",
        "max_texture": 1024,
        "quality": 82,
    },
    {
        "key": "traffic",
        "source": "2024_koenigsegg_chimera.glb",
        "out": "traffic/2024-koenigsegg-chimera.glb",
        "kind": "traffic",
        "max_texture": 1024,
        "quality": 82,
    },
    {
        "key": "traffic",
        "source": "jeep_wrangler_rubicon_4xe_2024.glb",
        "out": "traffic/jeep-wrangler-rubicon-4xe-2024.glb",
        "kind": "traffic",
        "max_texture": 1024,
        "quality": 82,
    },
]


def log(*args):
    print(*args, flush=True)


def human(n: float) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.2f} MB"
    if n >= 1_000:
        return f"{n / 1_000:.1f} KB"
    return f"{int(n)} B"


# ---------------------------------------------------------------------------
# GLB helpers
# ---------------------------------------------------------------------------

def read_glb_bytes(data: bytes) -> tuple[dict, bytes]:
    magic, version, total = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError("not a glTF 2.0 binary")
    offset = 12
    doc = None
    blob = b""
    while offset < total:
        length, ctype = struct.unpack_from("<II", data, offset)
        chunk = data[offset + 8: offset + 8 + length]
        if ctype == CHUNK_JSON:
            doc = json.loads(chunk.decode("utf-8").rstrip("\x00 "))
        elif ctype == CHUNK_BIN:
            blob = chunk
        offset += 8 + length
    if doc is None:
        raise ValueError("GLB has no JSON chunk")
    return doc, blob


def write_glb_bytes(doc: dict, blob: bytes) -> bytes:
    doc.setdefault("buffers", [{}])
    doc["buffers"][0]["byteLength"] = len(blob)
    jb = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    bb = bytes(blob) + b"\x00" * ((4 - len(blob) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    out = bytearray(struct.pack("<4sII", b"glTF", 2, total))
    out += struct.pack("<II", len(jb), CHUNK_JSON) + jb
    out += struct.pack("<II", len(bb), CHUNK_BIN) + bb
    return bytes(out)


def triangle_count(doc: dict) -> int:
    acc = doc.get("accessors", [])
    total = 0
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            if "indices" in prim:
                total += acc[prim["indices"]]["count"] // 3
            elif "POSITION" in prim.get("attributes", {}):
                total += acc[prim["attributes"]["POSITION"]]["count"] // 3
    return total


def _mat_mul(a, b):
    return [sum(a[r * 4 + k] * b[k * 4 + c] for k in range(4)) for r in range(4) for c in range(4)]


def _node_matrix(node):
    if "matrix" in node:
        m = node["matrix"]
        return [m[c * 4 + r] for r in range(4) for c in range(4)]
    t = node.get("translation", [0, 0, 0])
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    s = node.get("scale", [1, 1, 1])
    return [
        (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y - z * w) * s[1], 2 * (x * z + y * w) * s[2], t[0],
        2 * (x * y + z * w) * s[0], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z - x * w) * s[2], t[1],
        2 * (x * z - y * w) * s[0], 2 * (y * z + x * w) * s[1], (1 - 2 * (x * x + y * y)) * s[2], t[2],
        0, 0, 0, 1,
    ]


def _transform(m, v):
    return (
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3],
        m[4] * v[0] + m[5] * v[1] + m[6] * v[2] + m[7],
        m[8] * v[0] + m[9] * v[1] + m[10] * v[2] + m[11],
    )


def _world_matrices(doc: dict) -> dict[int, list[float]]:
    nodes = doc.get("nodes", [])
    parents = {}
    for i, node in enumerate(nodes):
        for c in node.get("children", []):
            parents[c] = i
    cache: dict[int, list[float]] = {}

    def get(i):
        if i in cache:
            return cache[i]
        m = _node_matrix(nodes[i])
        if i in parents:
            m = _mat_mul(get(parents[i]), m)
        cache[i] = m
        return m

    for i in range(len(nodes)):
        get(i)
    return cache


def _read_accessor(doc: dict, blob: bytes, idx: int):
    a = doc["accessors"][idx]
    bv = doc["bufferViews"][a["bufferView"]]
    comps = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
    fmt = {5126: "f", 5123: "H", 5125: "I", 5121: "B", 5122: "h", 5120: "b"}[a["componentType"]]
    size = struct.calcsize(fmt) * comps
    stride = bv.get("byteStride") or size
    base = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    if stride == size:
        flat = struct.unpack_from("<" + fmt * (a["count"] * comps), blob, base)
        return [flat[i * comps:(i + 1) * comps] for i in range(a["count"])]
    return [struct.unpack_from("<" + fmt * comps, blob, base + i * stride) for i in range(a["count"])]


def mesh_world_bounds(doc: dict) -> tuple[list[float], list[float], float, int]:
    """Returns world-space AABB, model height (for scaling) and triangle count."""
    wm = _world_matrices(doc)
    acc = doc.get("accessors", [])
    mn = [math.inf] * 3
    mx = [-math.inf] * 3
    for i, node in enumerate(doc["nodes"]):
        if "mesh" not in node:
            continue
        m = wm[i]
        for prim in doc["meshes"][node["mesh"]].get("primitives", []):
            pa = acc[prim["attributes"]["POSITION"]]
            if "min" not in pa:
                continue
            for cx in (pa["min"][0], pa["max"][0]):
                for cy in (pa["min"][1], pa["max"][1]):
                    for cz in (pa["min"][2], pa["max"][2]):
                        v = _transform(m, (cx, cy, cz))
                        for k in range(3):
                            mn[k] = min(mn[k], v[k])
                            mx[k] = max(mx[k], v[k])
    return mn, mx, mx[1] - mn[1], triangle_count(doc)


# ---------------------------------------------------------------------------
# Catalog / scan
# ---------------------------------------------------------------------------

def classify(name: str, tris: int = 0) -> str:
    low = name.lower()
    if any(k in low for k in ("jerez", "track", "circuit", "pista")):
        return "track"
    if any(k in low for k in ("bmw-s1000", "s1000rr", "motorcycle", "motogp", "ducati", "kawasaki", "yamaha-r", "cbr", "ninja", "panigale")):
        return "motorcycle"
    return "car"


def _scan_obj_bytes(data: bytes) -> dict:
    verts = tris = faces = 0
    objects: list[str] = []
    mtllib = None
    for raw in data.splitlines():
        line = raw.strip()
        if line.startswith("v "):
            verts += 1
        elif line.startswith("f "):
            faces += 1
            tris += max(0, len(line.split()) - 3)
        elif line.startswith("o "):
            if len(objects) < 24:
                objects.append(line[2:].strip())
        elif line.startswith("mtllib "):
            mtllib = line[7:].strip()
    return {"vertices": verts, "faces": faces, "triangles": tris, "nodes": objects, "mtllib": mtllib}


def _catalog_glb(label: str, data: bytes, path: str, source: str, size: int) -> dict:
    doc, _blob = read_glb_bytes(data)
    mn, mx, height, tris = mesh_world_bounds(doc)
    materials = [m.get("name", f"material_{i}") for i, m in enumerate(doc.get("materials", []))]
    node_names = [n.get("name", f"node_{i}") for i, n in enumerate(doc.get("nodes", []))][:60]
    return {
        "name": label,
        "path": path,
        "source": source,
        "format": "glb",
        "bytes": size,
        "triangles": tris,
        "meshes": len(doc.get("meshes", [])),
        "materials": len(materials),
        "textures": len(doc.get("textures", [])),
        "images": len(doc.get("images", [])),
        "nodes": len(doc.get("nodes", [])),
        "animations": len(doc.get("animations", [])),
        "skins": len(doc.get("skins", [])),
        "height": round(height, 3),
        "bounds": {"min": [round(v, 2) for v in mn], "max": [round(v, 2) for v in mx]},
        "nodeNames": node_names,
        "materialNames": materials[:40],
    }


def scan_library(library: Path, zip_path: Path | None = None) -> list[dict]:
    entries: list[dict] = []
    if not library.exists():
        raise FileNotFoundError(f"model library not found: {library}")
    seen_real = set()
    for dirpath, _dirs, files in os.walk(library):
        for fn in sorted(files):
            ext = os.path.splitext(fn)[1].lower()
            if ext not in VEHICLE_EXTS:
                continue
            p = Path(dirpath) / fn
            rel = str(p.relative_to(library))
            seen_real.add(rel.replace("\\", "/"))
            data = p.read_bytes()
            label = p.stem
            entry = {
                "name": label,
                "path": rel,
                "source": "directory",
                "format": ext[1:],
                "bytes": len(data),
            }
            try:
                if ext == ".glb":
                    entry.update(_catalog_glb(label, data, rel, "directory", len(data)))
                elif ext == ".gltf":
                    doc = json.loads(data.decode("utf-8"))
                    entry.update({
                        "triangles": 0, "meshes": len(doc.get("meshes", [])),
                        "materials": len(doc.get("materials", [])),
                        "nodes": len(doc.get("nodes", [])),
                        "nodeNames": [n.get("name", "") for n in doc.get("nodes", [])][:40],
                    })
                    entry["triangles"] = sum(
                        doc["accessors"][pr["indices"]]["count"] // 3 if "indices" in pr
                        else doc["accessors"][pr["attributes"]["POSITION"]]["count"] // 3
                        for m in doc.get("meshes", []) for pr in m.get("primitives", [])
                    )
                elif ext == ".obj":
                    info = _scan_obj_bytes(data)
                    entry.update({
                        "triangles": info["triangles"], "vertices": info["vertices"],
                        "meshes": max(1, len(info["nodes"])), "materials": 1 if info["mtllib"] else 0,
                        "mtllib": info["mtllib"], "nodeNames": info["nodes"],
                    })
                elif ext == ".fbx":
                    entry.update({"triangles": None, "note": "FBX is cataloged only; convert to GLB before ingestion."})
            except Exception as exc:  # noqa: BLE001 - catalog must never crash on a bad asset
                entry["error"] = f"{type(exc).__name__}: {exc}"
            entry["category"] = classify(rel, entry.get("triangles") or 0)
            entries.append(entry)

    # Zip-only sources (e.g. the S1000RR .glb lives inside model.zip).
    if zip_path and zip_path.exists():
        try:
            with zipfile.ZipFile(zip_path) as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    name = info.filename
                    ext = os.path.splitext(name)[1].lower()
                    if ext not in VEHICLE_EXTS:
                        continue
                    rel_inside = name[len("model/"):] if name.startswith("model/") else name
                    if rel_inside in seen_real:
                        continue  # already cataloged from directory
                    data = zf.read(info)
                    label = Path(name).stem.strip()
                    src = f"zip:{name}"
                    entry = {
                        "name": label, "path": name, "source": "zip", "zip": str(zip_path),
                        "format": ext[1:], "bytes": len(data),
                    }
                    try:
                        if ext == ".glb":
                            entry.update(_catalog_glb(label, data, name, src, len(data)))
                    except Exception as exc:  # noqa: BLE001
                        entry["error"] = f"{type(exc).__name__}: {exc}"
                    entry["category"] = classify(name, entry.get("triangles") or 0)
                    entries.append(entry)
        except zipfile.BadZipFile:
            pass

    entries.sort(key=lambda e: ({"track": 0, "motorcycle": 1, "car": 2}.get(e["category"], 3), e["name"].lower()))
    return entries


def print_catalog(entries: list[dict]):
    log("\nRIDGELINE GP — local 3D library scan")
    log("=" * 78)
    for cat, heading in (("motorcycle", "MOTORCYCLES (primary player vehicles)"), ("car", "CARS (optional traffic / unlockables)"), ("track", "TRACKS / ENVIRONMENTS")):
        rows = [e for e in entries if e["category"] == cat]
        log(f"\n{heading} — {len(rows)}")
        for e in rows:
            tris = e.get("triangles")
            tri_s = f"{tris:,} tris" if isinstance(tris, int) and tris else "tris n/a"
            extra = f"{e.get('meshes', '?')} meshes · {e.get('materials', '?')} mats · {e.get('nodes', '?')} nodes"
            log(f"  • {e['name']}")
            log(f"      {human(e['bytes'])} · {tri_s} · {extra}")
            log(f"      source: {e['source']} :: {e['path']}")
            if e.get("error"):
                log(f"      ERROR: {e['error']}")
    if not any(e["category"] == "motorcycle" for e in entries):
        log("\n  ! No standalone motorcycle was found in the extracted folder; check zip archives.")


# ---------------------------------------------------------------------------
# Texture optimization
# ---------------------------------------------------------------------------

def _optimize_texture(name: str, data: bytes, max_size: int, quality: int):
    """Returns (new_bytes, mime, new_dims, note)."""
    from PIL import Image

    im = Image.open(io.BytesIO(data))
    im.load()
    old_dims = im.size
    if max(im.size) > max_size:
        im.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
    has_alpha = False
    if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        alpha = rgba.getchannel("A")
        has_alpha = alpha.getextrema()[0] < 250
    is_small_icon = max(old_dims) <= 64

    def enc_png(img):
        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True, compress_level=9)
        return buf.getvalue()

    def enc_jpg(img, q):
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=q, optimize=True, progressive=False, subsampling=1)
        return buf.getvalue()

    low = name.lower()
    normal = "_n" in low or "normal" in low
    if has_alpha:
        out, mime = enc_png(im.convert("RGBA")), "image/png"
    elif is_small_icon and im.mode == "RGBA":
        # Tiny icons are cheaper and safer as PNG.
        out, mime = enc_png(im.convert("RGBA")), "image/png"
    else:
        rgb = im.convert("RGB")
        jpg_q = min(95, quality + (6 if normal else 0))
        jpg = enc_jpg(rgb, jpg_q)
        # Preserve crisp line-art when PNG is actually smaller.
        if max(old_dims) <= 256:
            png = enc_png(rgb)
            if len(png) < len(jpg):
                out, mime = png, "image/png"
            else:
                out, mime = jpg, "image/jpeg"
        else:
            out, mime = jpg, "image/jpeg"
    note = "alpha" if has_alpha else ("jpg" if mime == "image/jpeg" else "png")
    if len(out) > len(data) and tuple(im.size) == tuple(old_dims) and mime != "image/jpeg":
        out, mime, note = data, (im.format or "image/png").lower(), "kept"
        mime = "image/png" if "png" in mime else mime
    return out, mime, im.size, old_dims, note


def optimize_glb_images(doc: dict, blob: bytes, max_size: int, quality: int):
    """Resize/re-encode every embedded image and rebuild the buffer cleanly."""
    from PIL import Image  # noqa: F401 - fail early with a useful message

    images = doc.get("images", [])
    image_views = {img["bufferView"] for img in images if "bufferView" in img}
    bvs = doc.get("bufferViews", [])
    new_bv: list[dict] = []
    remap: dict[int, int] = {}
    out = bytearray()
    before = len(blob)

    for idx, bv in enumerate(bvs):
        if idx in image_views:
            continue
        data = blob[bv.get("byteOffset", 0): bv.get("byteOffset", 0) + bv["byteLength"]]
        pad = (4 - len(out) % 4) % 4
        out += b"\x00" * pad
        nb = {k: v for k, v in bv.items() if k not in ("byteOffset", "byteLength")}
        nb["buffer"] = 0
        nb["byteOffset"] = len(out)
        nb["byteLength"] = len(data)
        out += data
        remap[idx] = len(new_bv)
        new_bv.append(nb)

    for acc in doc.get("accessors", []):
        if "bufferView" in acc and acc["bufferView"] in remap:
            acc["bufferView"] = remap[acc["bufferView"]]
        sparse = acc.get("sparse")
        if sparse:
            for key in ("indices", "values"):
                if key in sparse and sparse[key].get("bufferView") in remap:
                    sparse[key]["bufferView"] = remap[sparse[key]["bufferView"]]

    texture_report = []
    for i, img in enumerate(images):
        if "bufferView" not in img:
            continue
        old_bv = bvs[img["bufferView"]]
        raw = blob[old_bv.get("byteOffset", 0): old_bv.get("byteOffset", 0) + old_bv["byteLength"]]
        try:
            new_data, mime, dims, old_dims, note = _optimize_texture(
                img.get("name", f"image_{i}"), raw, max_size, quality
            )
        except Exception as exc:  # noqa: BLE001 - keep the original texture on failure
            log(f"      ! texture {i} ({img.get('name')}): {type(exc).__name__}: {exc}; keeping original")
            new_data, mime, dims, old_dims, note = raw, img.get("mimeType", "image/png"), (0, 0), (0, 0), "kept"
        pad = (4 - len(out) % 4) % 4
        out += b"\x00" * pad
        nv = {"buffer": 0, "byteOffset": len(out), "byteLength": len(new_data)}
        out += new_data
        img["bufferView"] = len(new_bv)
        img["mimeType"] = mime
        img.pop("uri", None)
        new_bv.append(nv)
        texture_report.append({
            "name": img.get("name", f"image_{i}"), "from": list(old_dims), "to": list(dims),
            "bytesIn": len(raw), "bytesOut": len(new_data), "mime": mime, "kind": note,
        })

    pad = (4 - len(out) % 4) % 4
    out += b"\x00" * pad
    doc["bufferViews"] = new_bv
    doc["buffers"] = [{"byteLength": len(out)}]
    log(f"      textures: {len(texture_report)} images {human(before - (len(blob) - 0))} bin -> {human(len(out))} bin (max {max_size}px)")
    return doc, bytes(out), texture_report


def ensure_node_modules() -> str:
    env = os.environ.get("INGEST_NODE_MODULES")
    if env:
        p = Path(env)
        if (p / "@gltf-transform" / "core").exists():
            return str(p)
        raise FileNotFoundError(f"INGEST_NODE_MODULES={env} does not contain @gltf-transform/core")
    cache = TOOLS_CACHE / "node_modules"
    if (cache / "@gltf-transform" / "core").exists() and (cache / "draco3dgltf").exists():
        return str(cache)
    TOOLS_CACHE.mkdir(parents=True, exist_ok=True)
    log("  · installing offline GLB optimizer packages into tools/.cache (dev-only, git-ignored)…")
    cmd = [
        "npm", "install", "--prefix", str(TOOLS_CACHE), "--no-save", "--no-audit", "--no-fund",
        "--loglevel=error", "@gltf-transform/core", "@gltf-transform/extensions", "draco3dgltf",
    ]
    subprocess.run(cmd, check=True)
    if not (cache / "@gltf-transform" / "core").exists():
        # npm --prefix without package.json uses <prefix>/lib/node_modules on some npm versions.
        alt = TOOLS_CACHE / "lib" / "node_modules"
        if (alt / "@gltf-transform" / "core").exists():
            return str(alt)
    return str(cache)


def get_source_bytes(source: str, library: Path, zip_path: Path | None) -> bytes:
    if source.startswith("zip:"):
        member = source[4:]
        with zipfile.ZipFile(zip_path) as zf:
            return zf.read(member)
    p = library / source
    if not p.exists():
        raise FileNotFoundError(f"source not found: {p}")
    return p.read_bytes()


def optimize_glb(source_bytes: bytes, out_path: Path, *, max_size: int, quality: int, node_modules: str, label: str) -> dict:
    doc, blob = read_glb_bytes(source_bytes)
    before_tris = triangle_count(doc)
    log(f"  · {label}: {human(len(source_bytes))}, {before_tris:,} triangles")
    with tempfile.TemporaryDirectory(prefix="ridgeline-ingest-") as td:
        tmp_in = Path(td) / "textures.glb"
        doc, blob, tex_report = optimize_glb_images(doc, blob, max_size, quality)
        tmp_in.write_bytes(write_glb_bytes(doc, blob))
        out_path.parent.mkdir(parents=True, exist_ok=True)
        helper = Path(__file__).resolve().parent / "optimize_glb.mjs"
        proc = subprocess.run(
            ["node", str(helper), str(tmp_in), str(out_path), node_modules],
            capture_output=True, text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"optimize_glb.mjs failed:\n{proc.stdout}\n{proc.stderr}")
        summary = json.loads(proc.stdout.strip().splitlines()[-1])
        summary["textures"] = tex_report
        summary["sourceBytes"] = len(source_bytes)
        summary["ratio"] = round(summary["bytes"] / len(source_bytes), 3)
        log(f"      → {human(summary['bytes'])} ({summary['ratio'] * 100:.1f}% of source), {summary['triangles']:,} tris, draco={summary['draco']}")
    return summary


# ---------------------------------------------------------------------------
# Jerez centerline extraction (runs on the original geometry before Draco)
# ---------------------------------------------------------------------------

def extract_jerez_centerline(doc: dict, blob: bytes, target_length: float = 4428.0) -> dict:
    """Finds the two road-edge boundary loops and pairs them into a centerline."""
    wm = _world_matrices(doc)
    road = None
    for i, node in enumerate(doc["nodes"]):
        if "mesh" not in node:
            continue
        mesh = doc["meshes"][node["mesh"]]
        for prim in mesh.get("primitives", []):
            mat = doc["materials"][prim.get("material", 0)].get("name", "")
            if mat == "Jerez_Road_Baked" or ("road" in mat.lower() and "jerez" in mat.lower()):
                road = (node, prim)
                break
        if road:
            break
    if not road:
        raise RuntimeError("Jerez_Road_Baked mesh not found in Jerez GLB")
    node, prim = road
    m = wm[doc["nodes"].index(node)]
    pos = _read_accessor(doc, blob, prim["attributes"]["POSITION"])
    idx = [v[0] for v in _read_accessor(doc, blob, prim["indices"])] if "indices" in prim else list(range(len(pos)))
    verts = [_transform(m, v) for v in pos]

    key = lambda p: (round(p[0], 2), round(p[1], 2), round(p[2], 2))
    key_to_id: dict[tuple, int] = {}
    weld_pts: list[tuple] = []
    vid = []
    for v in verts:
        k = key(v)
        if k not in key_to_id:
            key_to_id[k] = len(weld_pts)
            weld_pts.append(k)
        vid.append(key_to_id[k])

    edges = collections.Counter()
    for t in range(0, len(idx), 3):
        a, b, c = vid[idx[t]], vid[idx[t + 1]], vid[idx[t + 2]]
        if len({a, b, c}) < 3:
            continue
        for u, v in ((a, b), (b, c), (c, a)):
            edges[(min(u, v), max(u, v))] += 1
    boundary = [e for e, n in edges.items() if n == 1]
    adj = collections.defaultdict(list)
    for a, b in boundary:
        adj[a].append(b)
        adj[b].append(a)

    seen: set[int] = set()
    loops: list[list[int]] = []
    for start in adj:
        if start in seen:
            continue
        loop = [start]
        seen.add(start)
        prev, cur = None, start
        while True:
            nxt = [x for x in adj[cur] if x != prev and x not in seen]
            if not nxt:
                break
            n = nxt[0]
            seen.add(n)
            loop.append(n)
            prev, cur = cur, n
        loops.append(loop)
    loops.sort(key=len, reverse=True)
    if len(loops) < 2:
        raise RuntimeError("could not find both Jerez road boundary loops")
    A = [weld_pts[i] for i in loops[0]]
    B = [weld_pts[i] for i in loops[1]]

    def nearest_on(p, poly):
        best = (math.inf, None)
        n = len(poly)
        for i in range(n):
            a = poly[i]
            b = poly[(i + 1) % n]
            abx, abz = b[0] - a[0], b[2] - a[2]
            apx, apz = p[0] - a[0], p[2] - a[2]
            L = abx * abx + abz * abz
            t = 0.0 if L == 0 else max(0.0, min(1.0, (apx * abx + apz * abz) / L))
            q = (a[0] + abx * t, a[1] + (b[1] - a[1]) * t, a[2] + abz * t)
            d = math.dist(p, q)
            if d < best[0]:
                best = (d, q)
        return best

    mids, widths = [], []
    for p in A:
        d, q = nearest_on(p, B)
        widths.append(d)
        mids.append(((p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5, (p[2] + q[2]) * 0.5))

    # Circular 9-tap smoothing removes boundary noise without rounding corners away.
    n = len(mids)
    smooth = []
    for i in range(n):
        taps = [mids[(i + j) % n] for j in range(-4, 5)]
        smooth.append(tuple(sum(p[k] for p in taps) / len(taps) for k in range(3)))

    def heading(a, b):
        return math.atan2(b[0] - a[0], b[2] - a[2])

    raw_len = sum(math.dist(smooth[i], smooth[(i + 1) % n]) for i in range(n))

    # Put s=0 on the start/finish straight, at the painted starting grid
    # (Grid_Baked mesh sits between the pits and the main grandstand).
    grid_center = None
    for gi, gnode in enumerate(doc["nodes"]):
        if "mesh" not in gnode:
            continue
        for prim in doc["meshes"][gnode["mesh"]].get("primitives", []):
            mat = doc["materials"][prim.get("material", 0)].get("name", "")
            if "grid" not in mat.lower():
                continue
            gm = wm[gi]
            gx = gy = gz = 0.0
            gcount = 0
            for v in _read_accessor(doc, blob, prim["attributes"]["POSITION"]):
                w = _transform(gm, v)
                gx += w[0]
                gy += w[1]
                gz += w[2]
                gcount += 1
            if gcount:
                grid_center = (gx / gcount, gy / gcount, gz / gcount)
            break
        if grid_center:
            break

    if grid_center is not None:
        gcx, gcz = grid_center[0], grid_center[2]
        start_idx = min(range(n), key=lambda i: (smooth[i][0] - gcx) ** 2 + (smooth[i][2] - gcz) ** 2)
    else:
        # Fallback: end of the longest low-curvature run (the main straight).
        curv = []
        for i in range(n):
            a, b, c = smooth[(i - 1) % n], smooth[i], smooth[(i + 1) % n]
            dth = (heading(b, c) - heading(a, b) + math.pi) % (2 * math.pi) - math.pi
            ds = (math.dist(a, b) + math.dist(b, c)) * 0.5
            curv.append(abs(dth) / max(ds, 1e-9))
        curv_s = [sum(curv[(i + j) % n] for j in range(-8, 9)) / 17 for i in range(n)]
        best_run, run_start, cur, st = 0, 0, 0, 0
        thr = 0.005 / (target_length / raw_len)
        for i in range(2 * n):
            if curv_s[i % n] < thr:
                if cur == 0:
                    st = i
                cur += 1
                if cur > best_run and cur <= n:
                    best_run, run_start = cur, st % n
            else:
                cur = 0
        start_idx = (run_start + int(best_run * 0.88)) % n
    smooth = smooth[start_idx:] + smooth[:start_idx]

    raw_len = sum(math.dist(smooth[i], smooth[(i + 1) % n]) for i in range(n))
    scale = target_length / raw_len
    step_m = 2.0
    count = int(round(target_length / step_m))
    step_raw = raw_len / count
    # cumulative raw distance along the smoothed polyline
    cum = [0.0]
    for i in range(n):
        cum.append(cum[-1] + math.dist(smooth[i], smooth[(i + 1) % n]))
    pts = []
    seg = 0
    for k in range(count):
        d = k * step_raw
        while seg < n - 1 and cum[seg + 1] < d:
            seg += 1
        if seg >= n - 1:
            seg = n - 1
        a, b = smooth[seg], smooth[(seg + 1) % n]
        span = max(1e-9, cum[seg + 1] - cum[seg])
        t = max(0.0, min(1.0, (d - cum[seg]) / span))
        p = tuple((a[j] + (b[j] - a[j]) * t) * scale for j in range(3))
        pts.append([round(p[0], 4), round(p[1], 4), round(p[2], 4)])
    width_scaled = sorted(widths)
    median_width = width_scaled[len(width_scaled) // 2] * scale
    return {
        "id": "jerez",
        "name": "Circuito de Jerez – Ángel Nieto",
        "locality": "Jerez de la Frontera, Spain",
        "length": round(target_length, 2),
        "step": step_m,
        "count": count,
        "width": round(median_width, 3),
        "scale": round(scale, 8),
        "rawLength": round(raw_len, 3),
        "pointOrder": "s = 0 at the Jerez starting grid on the main straight, increasing in riding direction",
        "grid": [round(grid_center[0] * scale, 3), round(grid_center[2] * scale, 3)] if grid_center else None,
        "points": pts,
    }


# ---------------------------------------------------------------------------
# Manifest
# ---------------------------------------------------------------------------

def build_vehicle_manifest(catalog: list[dict], outputs: dict, centerline: dict | None, library: Path, zip_path: Path | None):
    bike_out = outputs.get("bike")
    jerez_out = outputs.get("jerez")
    # Dimensions measured from the source GLB world bounds (Y-up, front = -Z).
    if bike_out:
        doc, _ = read_glb_bytes(get_source_bytes("zip:model/bmw-s1000rr-2019/source/8788 7  80884.glb", library, zip_path))
        mn, mx, height, _ = mesh_world_bounds(doc)
        dims = {
            "width": round(mx[0] - mn[0], 3),
            "height": round(height, 3),
            "length": round(mx[2] - mn[2], 3),
            "wheelbase": 1.516,
            "frontWheel": {"x": 0.0, "y": -0.23, "z": -0.76, "radius": 0.316},
            "rearWheel": {"x": -0.025, "y": -0.194, "z": 0.756, "radius": 0.352},
            "groundOffset": 0.546,
            "headstock": {"x": 0.0, "y": 0.295, "z": -0.476},
        }
    else:
        dims = {}

    bike = {
        "id": "bmw-s1000rr-2019",
        "name": "BMW S1000RR",
        "subtitle": "2019 · Inline-4 Superbike",
        "model": "./assets/models/bikes/bmw-s1000rr-2019.glb",
        "category": "motorcycle",
        "source": "zip:model/bmw-s1000rr-2019/source/8788 7  80884.glb",
        "available": bool(bike_out),
        "dimensions": dims,
        "stats": {
            "sourceBytes": bike_out["sourceBytes"] if bike_out else 0,
            "fileBytes": bike_out["bytes"] if bike_out else 0,
            "triangles": bike_out["triangles"] if bike_out else 0,
            "materials": bike_out["materials"] if bike_out else 0,
            "draco": bool(bike_out and bike_out.get("draco")),
        },
        "physics": {
            "massKg": 197,
            "wheelbaseM": 1.516,
            "rakeDeg": 23.9,
            "trailM": 0.094,
            "cgHeightM": 0.54,
            "frontWeightBias": 0.54,
            "steeringMaxDeg": 24,
            "steeringRateDegS": 150,
            "maxLeanDeg": 50,
            "leanRateDegS": 115,
            "leanDamping": 7.8,
            "frontSpringNPerM": 42000,
            "frontRebound": 9800,
            "frontCompression": 7600,
            "frontTravelM": 0.12,
            "rearSpringNPerM": 52000,
            "rearRebound": 8600,
            "rearCompression": 6800,
            "rearTravelM": 0.13,
            "tire": {
                "frontRadiusM": 0.316,
                "rearRadiusM": 0.345,
                "pacejkaB": 11.2,
                "pacejkaC": 1.55,
                "pacejkaD": 1.24,
                "pacejkaE": 0.42,
                "frontPeakGrip": 1.25,
                "rearPeakGrip": 1.20,
                "slipPeakDeg": 7.5,
            },
            "engine": {
                "idleRpm": 1400,
                "redlineRpm": 14500,
                "shiftUpRpm": 13600,
                "shiftDownRpm": 6200,
                "peakTorqueNm": 113,
                "peakTorqueRpm": 10000,
                "engineBrakeNm": 22,
                "inertiaKgM2": 0.075,
                "primaryRatio": 1.55,
                "finalDriveRatio": 2.45,
                "gearRatios": [2.95, 2.35, 1.98, 1.78, 1.66, 1.602],
                "drivetrainEfficiency": 0.9,
                "shiftCutS": 0.055,
                "clutchEngageS": 0.32,
                "revMatchWindowRpm": 900,
            },
            "aero": {
                "dragAreaCdA": 0.33,
                "tuckCdA": 0.285,
                "rollingResistance": 0.018,
            },
            "brakes": {
                "frontMaxForceN": 4600,
                "rearMaxForceN": 1350,
                "frontBias": 0.78,
                "discHeatRate": 0.00055,
                "discCoolRate": 0.22,
            },
            "transmission": {"gears": 6, "manual": True, "quickShift": True, "autoBlip": True},
            "assists": {"abs": 1, "wheelieControl": 1, "tractionControl": 1},
        },
        "rig": {
            "detect": "filename+tokens",
            "frontWheelPivot": ["wheel_lf"],
            "frontWheelSpin": ["wheel_lf.child", "wheel_lf.child.001"],
            "rearWheelPivot": ["wheel_lr"],
            "rearWheelSpin": ["wheel_lr.child", "wheel_lr.child.001"],
            "frontDisc": ["bikedisc_f"],
            "rearDisc": ["bikedisc_r"],
            "forkUpper": ["forks_u"],
            "forkLower": ["forks_l"],
            "handlebars": ["handlebars"],
            "swingarm": ["swingarm"],
            "steering": ["forks_u", "forks_l", "handlebars", "misc_c", "misc_d", "wheel_lf.child", "wheel_lf.child.001", "bikedisc_f", "bmws19_wings"],
            "exhaust": ["bmws19_exh_1", "exhaust", "exhaust_2"],
            "windscreen": ["misc_f.003"],
            "fairings": ["bodyshell", "bodyshell.001", "misc_g", "misc_f", "misc_f.002", "extra_1"],
            "headlights": ["headlight_l", "headlight_r", "headlight_l.001", "headlight_r.001", "misc_f.001"],
            "taillights": ["taillight_l", "taillight_r", "taillight_l.001", "taillight_r.001"],
            "dials": ["dials"],
            "licencePlate": ["misc_e"],
        },
        "materials": {
            "paint": ["Material.002", "bmws_sign_1", "bmws_sign_1.001", "Material.010", "Material.004"],
            "engine": ["Material.003", "Material.005", "Material.006", "Material.009", "Material.011", "eng", "m"],
            "carbon": ["Material.007", "Material.008"],
            "glass": ["vehicle_generic_glasswindows2"],
            "lights": ["lights_f", "light_t", "dashb", "script_rt_dials_race"],
            "rubber": ["tire", "black_2", "black_2.001"],
            "rims": ["rim"],
            "brakeDisc": ["disk"],
            "exhaust": ["ex_1", "Material.011"],
            "brushedMetal": ["hand", "sw", "Material.006"],
            "chrome": ["vehicle_generic_smallspecmap [PRIMARY]", "vehicle_generic_smallspecmap [PRIMARY].001"],
            "decal": ["vehicle_licenseplate"],
        },
        "liveries": [
            {"id": "motorsport", "name": "M Motorsport", "paint": "#e8eef2", "accent": "#1c69d4", "clearcoat": 1.0},
            {"id": "carbon", "name": "M Carbon", "paint": "#1b1e23", "accent": "#d9252a", "clearcoat": 1.0},
            {"id": "midnight", "name": "Midnight Metallic", "paint": "#0e1d3a", "accent": "#f2b632", "clearcoat": 1.0},
        ],
    }

    traffic = []
    for t in INGEST_TARGETS:
        if t["kind"] != "traffic":
            continue
        out = outputs.get(t["key"] + ":" + t["out"]) or outputs.get(t["out"])
        if not out:
            continue
        traffic.append({
            "id": Path(t["out"]).stem,
            "name": "Koenigsegg Chimera" if "koenigsegg" in t["out"] else "Jeep Wrangler Rubicon 4xe",
            "model": "./assets/models/" + t["out"],
            "stats": {
                "sourceBytes": out["sourceBytes"], "fileBytes": out["bytes"],
                "triangles": out["triangles"], "draco": bool(out.get("draco")),
            },
        })

    manifest = {
        "version": 2,
        "title": "RIDGELINE GP",
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "coordinateSystem": "glTF Y-up, meters; front of bike = -Z; track s increases along centerline.",
        "track": {
            "id": "jerez",
            "name": "Circuito de Jerez – Ángel Nieto",
            "locality": "Jerez de la Frontera, Spain",
            "model": "./assets/models/tracks/jerez.glb",
            "centerline": "./assets/data/jerez.json",
            "lengthM": target_or(centerline, 4428.0),
            "widthM": round(centerline["width"], 2) if centerline else 0,
            "scale": centerline["scale"] if centerline else 1,
            "stats": {
                "sourceBytes": jerez_out["sourceBytes"] if jerez_out else 0,
                "fileBytes": jerez_out["bytes"] if jerez_out else 0,
                "triangles": jerez_out["triangles"] if jerez_out else 0,
                "draco": bool(jerez_out and jerez_out.get("draco")),
            },
            "sectors": [0.33, 0.66],
        },
        "bikes": [bike],
        "traffic": traffic,
        "catalog": [
            {
                "name": e["name"], "category": e["category"], "format": e["format"],
                "bytes": e["bytes"], "triangles": e.get("triangles"), "source": e["source"],
                "path": e["path"], "shipped": shipped_for(e, INGEST_TARGETS),
            }
            for e in catalog
        ],
        "garage": {
            "defaultBike": bike["id"],
            "defaultLivery": "motorsport",
            "setups": [
                {"id": "race", "name": "Race", "description": "Balanced slicks, stock gearing, medium TC.", "tune": {"tc": 1.0, "gearBias": 0.0, "brakeBias": 0.78}},
                {"id": "wet", "name": "Wet", "description": "Softer torque map, earlier shifts, more TC and engine braking.", "tune": {"tc": 1.3, "gearBias": -0.04, "brakeBias": 0.74}},
                {"id": "top", "name": "Top Speed", "description": "Taller final drive for the long Jerez straight.", "tune": {"tc": 0.85, "gearBias": 0.07, "brakeBias": 0.80}},
            ],
        },
    }
    return manifest


def target_or(c, fallback):
    return c["length"] if c else fallback


def shipped_for(entry: dict, targets: list[dict]) -> bool:
    """True only when a target matches this source *and* its output exists on disk."""
    return any(
        (entry["path"].endswith(t["source"].replace("zip:", "")) or entry["path"] == t["source"])
        and (ASSET_ROOT / t["out"]).is_file()
        for t in targets
    )


# ---------------------------------------------------------------------------
# CLI commands
# ---------------------------------------------------------------------------

def cmd_scan(library: Path, zip_path: Path | None) -> list[dict]:
    entries = scan_library(library, zip_path)
    print_catalog(entries)
    DATA_ROOT.mkdir(parents=True, exist_ok=True)
    cat_path = ASSET_ROOT / "catalog.json"
    cat_path.parent.mkdir(parents=True, exist_ok=True)
    cat_path.write_text(json.dumps({"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "library": str(library), "entries": entries}, indent=2, ensure_ascii=False))
    log(f"\nCatalog saved to {cat_path.relative_to(ROOT)} ({len(entries)} entries).")
    return entries


def cmd_ingest(library: Path, zip_path: Path | None, only: set[str] | None, max_texture: int | None, keep_raw_outputs: bool = False) -> dict:
    entries = scan_library(library, zip_path)
    node_modules = ensure_node_modules()
    outputs: dict = {}
    centerline = None
    DATA_ROOT.mkdir(parents=True, exist_ok=True)

    for t in INGEST_TARGETS:
        key, out_rel, kind = t["key"], t["out"], t["kind"]
        if only and key not in only and out_rel not in only:
            continue
        try:
            src = get_source_bytes(t["source"], library, zip_path)
        except Exception as exc:  # noqa: BLE001
            log(f"  ! skipping {t['source']}: {exc}")
            continue
        log(f"\n→ {kind}: {t['source']}  ⇒  assets/models/{out_rel}")
        if kind == "track" and centerline is None:
            doc, blob = read_glb_bytes(src)
            centerline = extract_jerez_centerline(doc, blob)
            (DATA_ROOT / "jerez.json").write_text(json.dumps(centerline, separators=(",", ":")))
            log(f"      centerline: {centerline['count']} points · {centerline['length']} m · width {centerline['width']} m · scale {centerline['scale']}")
        mx = max_texture or t["max_texture"]
        summary = optimize_glb(
            src, ASSET_ROOT / out_rel, max_size=mx, quality=t["quality"], node_modules=node_modules,
            label=Path(out_rel).name,
        )
        summary["out"] = "assets/models/" + out_rel
        outputs[out_rel] = summary
        outputs[key] = summary

    # If only some targets were rebuilt, fall back to on-disk metrics for the rest.
    manifest = build_vehicle_manifest(entries, outputs, centerline, library, zip_path)
    # Merge with existing manifest stats for skipped targets so partial rebuilds stay accurate.
    manifest_path = ROOT / "vehicles.json"
    if manifest_path.exists() and only:
        try:
            old = json.loads(manifest_path.read_text())
            for section in ("bikes", "traffic"):
                old_by_model = {v.get("model"): v for v in old.get(section, [])}
                for v in manifest.get(section, []):
                    prev = old_by_model.get(v.get("model"))
                    if prev:
                        if v["stats"].get("fileBytes", 0) == 0:
                            v["stats"] = prev["stats"]
                        if section == "bikes":
                            # Preserve measured dimensions and rig info when bike wasn't rebuilt.
                            if not v.get("dimensions") and prev.get("dimensions"):
                                v["dimensions"] = prev["dimensions"]
            if not centerline and old.get("track"):
                manifest["track"] = old["track"]
        except Exception:  # noqa: BLE001
            pass
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    log(f"\nManifest written: vehicles.json")
    return manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description="Scan and optimize the local 3D vehicle library for RIDGELINE GP.")
    parser.add_argument("command", nargs="?", default="all", choices=["scan", "ingest", "all"])
    parser.add_argument("--library", type=Path, default=DEFAULT_LIBRARY)
    parser.add_argument("--zip", type=Path, default=DEFAULT_ZIP)
    parser.add_argument("--only", default="", help="comma separated ingest keys/out names: bike,jerez,traffic")
    parser.add_argument("--max-texture", type=int, default=0, help="override max texture dimension for this run")
    args = parser.parse_args(argv)

    global ASSET_ROOT, DATA_ROOT
    only = {s.strip() for s in args.only.split(",") if s.strip()} or None
    if args.command in ("scan", "all"):
        cmd_scan(args.library, args.zip)
    if args.command in ("ingest", "all"):
        cmd_ingest(args.library, args.zip, only, args.max_texture or None)


if __name__ == "__main__":
    main()
