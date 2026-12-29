#!/usr/bin/env python3
"""Generate the candela PWA icons (#194) into apps/web/pwa/icons/.

Maskable-safe: the glowing cube glyph sits inside the central 80% safe
zone on the theme background (#0d1117). Deterministic — re-run to rebuild.
"""
from pathlib import Path
import sys

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / "apps/web" / "pwa" / "icons"
BG = (13, 17, 23)
ACCENT = (139, 92, 246)   # violet, matches the smoke-demo monkey material
EDGE = (230, 237, 243)


def draw_icon(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size), BG)
    d = ImageDraw.Draw(img)
    # subtle radial glow behind the glyph
    cx = cy = size / 2
    r_max = size * 0.42
    for i in range(24):
        t = i / 23
        r = r_max * (1 - t * 0.7)
        alpha = int(70 * (1 - t))
        d.ellipse([cx - r, cy - r, cx + r, cy + r],
                  fill=(int(ACCENT[0] * alpha / 255 * 2 + BG[0]),
                        int(ACCENT[1] * alpha / 255 * 2 + BG[1]),
                        int(ACCENT[2] * alpha / 255 * 2 + BG[2])))
    # cube glyph: front square + offset top face, inside the 80% safe zone
    half = size * 0.20
    front = [cx - half, cy - half, cx + half, cy + half]
    d.rectangle(front, outline=EDGE, width=max(2, size // 64))
    d.rectangle([cx - half * 0.8, cy - half * 0.8, cx + half * 0.8, cy + half * 0.8],
                outline=ACCENT, width=max(2, size // 64))
    # top face parallelogram
    shift = half * 0.45
    d.line([(front[0], front[1]), (front[0] + shift, front[1] - shift)], fill=EDGE, width=max(2, size // 64))
    d.line([(front[2], front[1]), (front[2] + shift, front[1] - shift)], fill=EDGE, width=max(2, size // 64))
    d.line([(front[0] + shift, front[1] - shift), (front[2] + shift, front[1] - shift)],
           fill=EDGE, width=max(2, size // 64))
    return img


def check_icons() -> int:
    """Verify committed icons match a fresh render, pixel-for-pixel.

    PNG bytes are not a stable gate: Pillow's encoder output varies across
    platform builds (Windows vs Linux, same Pillow 13.0.0), so a byte-level
    `git diff --exit-code` fails on correct icons. Decoded pixels are the
    correctness check — regeneration must reproduce every pixel exactly.
    """
    bad = 0
    for size in (192, 512):
        path = OUT / f"icon-{size}.png"
        if not path.is_file():
            print(f"missing {path}")
            bad += 1
            continue
        fresh = draw_icon(size)
        committed = Image.open(path).convert("RGB")
        if committed.size != fresh.size or committed.tobytes() != fresh.tobytes():
            print(f"{path}: pixels differ from fresh render")
            bad += 1
        else:
            print(f"{path}: pixels match fresh render")
    return 1 if bad else 0


def main():
    if "--check" in sys.argv:
        raise SystemExit(check_icons())
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (192, 512):
        draw_icon(size).save(OUT / f"icon-{size}.png")
        print(f"wrote {OUT / f'icon-{size}.png'}")


if __name__ == "__main__":
    main()
