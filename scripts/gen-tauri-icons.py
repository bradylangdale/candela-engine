#!/usr/bin/env python3
# #195 (M5-2): generate the Tauri shell icons from one 512x512 source.
# Same approach as scripts/gen-pwa-icons.py (on feat/194-pwa): draw once,
# emit PNG + ICO; --check compares decoded pixels so the gate is
# platform-independent (PNG bytes differ across Pillow builds).
#   python3 scripts/gen-tauri-icons.py [--check]
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "apps" / "desktop" / "src-tauri" / "icons"


def draw(size: int) -> Image.Image:
    img = Image.new("RGBA", (size, size), (10, 16, 48, 255))
    d = ImageDraw.Draw(img)
    # Candela mark: violet diamond on the shell background.
    cx = cy = size / 2
    r = size * 0.30
    d.polygon(
        [(cx, cy - r), (cx + r, cy), (cx, cy + r), (cx - r, cy)],
        fill=(124, 92, 255, 255),
    )
    d.ellipse(
        [cx - r * 0.42, cy - r * 0.42, cx + r * 0.42, cy + r * 0.42],
        fill=(255, 255, 255, 255),
    )
    return img


def generate() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    src = draw(512)
    src.save(OUT / "icon-512.png")
    src.save(OUT / "icon.ico", sizes=[(256, 256), (64, 64), (32, 32), (16, 16)])


def check() -> bool:
    ok = True
    expected = draw(512)
    for name in ("icon-512.png", "icon.ico"):
        if not (OUT / name).exists():
            print(f"missing {name}", file=sys.stderr)
            ok = False
    if (OUT / "icon-512.png").exists():
        got = Image.open(OUT / "icon-512.png").convert("RGBA")
        if got.size != expected.size or got.tobytes() != expected.tobytes():
            print("icon-512.png pixels differ from generated source", file=sys.stderr)
            ok = False
    return ok


if __name__ == "__main__":
    if "--check" in sys.argv:
        sys.exit(0 if check() else 1)
    generate()
    print(f"icons written to {OUT}")
