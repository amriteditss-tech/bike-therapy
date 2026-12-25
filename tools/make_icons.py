#!/usr/bin/env python3
"""Generate the RIDGELINE app icons with nothing but the Python standard library.

Usage:
    python3 tools/make_icons.py

Draws a supersampled low-poly ridge, a golden-hour sun, a winding orange trail and
a tiny trail-marker flag, then downsamples to crisp PNG files in ../icons.
No Pillow, no ImageMagick, no network access required.
"""
from __future__ import annotations

import math
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "icons"


def clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else hi if v > hi else v


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def mix(c1, c2, t: float):
    return (lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t))


def smoothstep(a: float, b: float, x: float) -> float:
    t = clamp((x - a) / (b - a))
    return t * t * (3 - 2 * t)


def make_inside(poly):
    """Return a fast point-in-polygon tester plus its bounding box."""
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    bbox = (min(xs), min(ys), max(xs), max(ys))
    n = len(poly)

    def inside(x: float, y: float) -> bool:
        if x < bbox[0] or x > bbox[2] or y < bbox[1] or y > bbox[3]:
            return False
        hit = False
        j = n - 1
        for i in range(n):
            xi, yi = poly[i]
            xj, yj = poly[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                hit = not hit
            j = i
        return hit

    return inside, bbox


# ───────────────────────────── artwork geometry ─────────────────────────────

SUN = (0.662, 0.328, 0.132)

RIDGE_BACK = [
    (0.0, 0.74), (0.17, 0.475), (0.31, 0.62), (0.50, 0.535),
    (0.72, 0.685), (1.0, 0.555), (1.0, 1.1), (0.0, 1.1),
]
SNOW_1 = [(0.17, 0.475), (0.238, 0.562), (0.207, 0.546), (0.178, 0.584), (0.142, 0.548), (0.106, 0.568)]
SNOW_2 = [(0.50, 0.535), (0.548, 0.593), (0.52, 0.58), (0.497, 0.602), (0.469, 0.582), (0.452, 0.594)]

RIDGE_FRONT = [
    (0.0, 0.845), (0.16, 0.685), (0.33, 0.79), (0.52, 0.72),
    (0.72, 0.85), (0.89, 0.75), (1.0, 0.835), (1.0, 1.1), (0.0, 1.1),
]

TRAIL = [
    (0.155, 0.675, 0.011),
    (0.24, 0.732, 0.016),
    (0.36, 0.778, 0.022),
    (0.50, 0.79, 0.027),
    (0.642, 0.80, 0.033),
    (0.742, 0.838, 0.041),
    (0.70, 0.888, 0.049),
    (0.56, 0.928, 0.058),
    (0.475, 0.972, 0.067),
    (0.455, 1.04, 0.08),
]

inside_back, _ = make_inside(RIDGE_BACK)
inside_front, _ = make_inside(RIDGE_FRONT)
inside_snow1, _ = make_inside(SNOW_1)
inside_snow2, _ = make_inside(SNOW_2)
inside_flag, _ = make_inside([(0.166, 0.556), (0.244, 0.58), (0.166, 0.608)])

FLAG_POLE_X = 0.158
FLAG_POLE_W = 0.0085
FLAG_POLE_TOP = 0.555
FLAG_POLE_BOTTOM = 0.682


def trail_sample(x: float, y: float):
    """Closest point on the trail ribbon: returns (distance, width) or None."""
    best = None
    for i in range(len(TRAIL) - 1):
        ax, ay, aw = TRAIL[i]
        bx, by, bw = TRAIL[i + 1]
        dx, dy = bx - ax, by - ay
        length_sq = dx * dx + dy * dy
        if length_sq <= 1e-12:
            continue
        t = clamp(((x - ax) * dx + (y - ay) * dy) / length_sq)
        px, py = ax + dx * t, ay + dy * t
        w = aw + (bw - aw) * t
        d = math.hypot(x - px, y - py)
        if best is None or d - w < best[0] - best[1]:
            best = (d, w)
    return best


def shade_icon(x: float, y: float, scale: float, rounded: bool):
    """Color for one supersampled pixel in [0,1] icon space. Returns (r,g,b,a) ints or None."""
    # Rounded-square mask (full-bleed icons skip it).
    if rounded:
        radius = 0.228
        qx = abs(x - 0.5) - (0.5 - radius)
        qy = abs(y - 0.5) - (0.5 - radius)
        ox, oy = max(qx, 0.0), max(qy, 0.0)
        if math.hypot(ox, oy) > radius or qx > radius or qy > radius:
            return None

    # Content coordinates: maskable icons zoom out a bit so nothing hits the safe-zone edge.
    cx = (x - 0.5) / scale + 0.5
    cy = (y - 0.5) / scale + 0.5

    # Background gradient: deep alpine teal, warming toward the horizon.
    top = (12.0, 40.0, 43.0)
    mid = (26.0, 84.0, 79.0)
    low = (9.0, 31.0, 34.0)
    if y < 0.7:
        col = mix(top, mid, smoothstep(0.0, 0.7, y) ** 1.15)
    else:
        col = mix(mid, low, smoothstep(0.7, 1.0, y))

    # Soft sky highlight top-left and vignette around the corners.
    hl = clamp(1.0 - math.hypot(x - 0.18, y + 0.04) / 0.62)
    col = mix(col, (64.0, 128.0, 122.0), hl * hl * 0.3)
    vig = smoothstep(0.42, 0.95, math.hypot(x - 0.5, y - 0.48))
    col = mix(col, (5.0, 18.0, 20.0), vig * 0.4)

    # Warm glow around the sun.
    sun_d = math.hypot(cx - SUN[0], cy - SUN[1])
    glow = clamp(1.0 - sun_d / 0.36)
    col = mix(col, (255.0, 166.0, 88.0), glow * glow * 0.52)

    # Sun disc with a soft radial gradient and a hot upper-left core.
    if sun_d <= SUN[2]:
        t = clamp(sun_d / SUN[2]) ** 1.35
        disc = mix((255.0, 243.0, 190.0), (255.0, 138.0, 52.0), t)
        core = clamp(1.0 - math.hypot(cx - (SUN[0] - 0.035), cy - (SUN[1] - 0.04)) / 0.095)
        disc = mix(disc, (255.0, 252.0, 232.0), core * core * 0.55)
        return (round(disc[0]), round(disc[1]), round(disc[2]), 255)

    # Far ridge with snow caps.
    if inside_back(cx, cy):
        g = smoothstep(0.46, 0.9, cy)
        ridge = mix((63.0, 131.0, 122.0), (32.0, 82.0, 78.0), g)
        if inside_snow1(cx, cy) or inside_snow2(cx, cy):
            snow = mix((255.0, 246.0, 230.0), (214.0, 232.0, 230.0), smoothstep(0.48, 0.6, cy))
            ridge = mix(ridge, snow, 0.94)
        col = ridge

    # Near ridge, deep silhouette with a hint of rim light on the left faces.
    if inside_front(cx, cy):
        g = smoothstep(0.68, 1.0, cy)
        ridge = mix((17.0, 51.0, 52.0), (6.0, 25.0, 27.0), g)
        rim = clamp(1.0 - math.hypot(cx - 0.16, cy - 0.685) / 0.2)
        ridge = mix(ridge, (46.0, 104.0, 98.0), rim * 0.35)
        col = ridge

        # Winding golden trail.
        sample = trail_sample(cx, cy)
        if sample is not None:
            dist, width = sample
            if dist <= width + 0.014:
                if dist <= width:
                    # Progress along the ribbon is approximated by y after the first bend.
                    t = clamp((cy - 0.675) / 0.37)
                    base = mix((255.0, 211.0, 95.0), (255.0, 116.0, 44.0), t ** 1.1)
                    shine = 1.0 - clamp(dist / width)
                    base = (min(255.0, base[0] + 26.0 * shine * shine), min(255.0, base[1] + 34.0 * shine * shine), base[2] + 30.0 * shine * shine)
                    col = base
                else:
                    col = (8.0, 27.0, 29.0)

    # Tiny trail-marker flag on the crest, standing in front of the far ridge.
    if abs(cx - FLAG_POLE_X) <= FLAG_POLE_W and FLAG_POLE_TOP <= cy <= FLAG_POLE_BOTTOM:
        col = (255.0, 243.0, 223.0)
    elif inside_flag(cx, cy):
        col = mix((255.0, 138.0, 62.0), (255.0, 92.0, 40.0), smoothstep(0.556, 0.608, cy))

    return (round(col[0]), round(col[1]), round(col[2]), 255)


def render(size: int, ss: int, rounded: bool, scale: float) -> bytearray:
    """Render at size*ss then box-downsample to size. Returns packed RGBA bytes."""
    hi = size * ss
    hi_pixels = [None] * (hi * hi)
    for py in range(hi):
        y = (py + 0.5) / hi
        row_offset = py * hi
        for px in range(hi):
            x = (px + 0.5) / hi
            hi_pixels[row_offset + px] = shade_icon(x, y, scale, rounded)

    out = bytearray(size * size * 4)
    n = ss * ss
    for oy in range(size):
        for ox in range(size):
            r = g = b = a = 0.0
            for sy in range(ss):
                base = (oy * ss + sy) * hi + ox * ss
                for sx in range(ss):
                    pix = hi_pixels[base + sx]
                    if pix is not None:
                        r += pix[0]
                        g += pix[1]
                        b += pix[2]
                        a += 255.0
            idx = (oy * size + ox) * 4
            if a > 0:
                inv = 255.0 / a  # premultiplied colour -> straight alpha in 0..255
                out[idx] = round(clamp(r * inv, 0, 255))
                out[idx + 1] = round(clamp(g * inv, 0, 255))
                out[idx + 2] = round(clamp(b * inv, 0, 255))
                out[idx + 3] = round(clamp(a / n, 0, 255))
            else:
                out[idx : idx + 4] = b"\x00\x00\x00\x00"
    return out


def write_png(path: Path, size: int, rgba: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    stride = size * 4
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # filter type 0
        raw += rgba[y * stride : (y + 1) * stride]

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    # sRGB chunk (perceptual) + physical pixel size (~96 dpi) for tidy metadata.
    png += chunk(b"sRGB", b"\x00")
    png += chunk(b"pHYs", struct.pack(">IIB", round(96 / 0.0254), round(96 / 0.0254), 1))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def main() -> int:
    ICONS.mkdir(parents=True, exist_ok=True)
    jobs = [
        ("icon-192.png", 192, 3, True, 1.0),
        ("icon-512.png", 512, 2, True, 1.0),
        ("icon-512-maskable.png", 512, 2, False, 0.8),
        ("apple-touch-icon.png", 180, 3, False, 1.0),
    ]
    total = 0
    for name, size, ss, rounded, scale in jobs:
        rgba = render(size, ss, rounded, scale)
        path = ICONS / name
        write_png(path, size, rgba)
        total += path.stat().st_size
        print(f"  wrote {path.relative_to(ROOT)} ({size}x{size}, {path.stat().st_size / 1024:.1f} KB)")
    print(f"  total {total / 1024:.1f} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
