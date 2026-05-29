#!/usr/bin/env python3
"""Forge logo — simple, elegant: a closed-loop arrow ring around a bold 'F'.

The ring with an arrowhead = the closed loop (re-train / revise / re-audit);
the 'F' = Forge. Rendered at 4x then downscaled for crisp anti-aliasing.

Outputs:
  forge_logo_mark.png   — square mark, transparent (for page header / video)
  forge_logo.pdf        — same mark, PDF (paper \\includegraphics)
  forge_logo_lockup.png — mark + 'Forge' wordmark, transparent
"""
from __future__ import annotations
import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent.resolve()
LATO_BLACK = "/usr/share/fonts/truetype/lato/Lato-Black.ttf"

AMBER = (232, 149, 28)      # ring
AMBER_HI = (246, 193, 119)  # gradient highlight
INK = (32, 34, 42)          # the F (reads on white)

SS = 4  # supersample


def _ring_arrow(d, cx, cy, r, width, color, start_deg, end_deg, head=1.0):
    """Draw a circular arc (start->end CCW in screen coords) with an arrowhead at the end."""
    bbox = [cx - r, cy - r, cx + r, cy + r]
    d.arc(bbox, start=start_deg, end=end_deg, fill=color, width=width)
    # arrowhead at end angle, tangent direction
    a = math.radians(end_deg)
    ex, ey = cx + r * math.cos(a), cy + r * math.sin(a)
    # tangent (CCW): derivative direction
    tx, ty = -math.sin(a), math.cos(a)
    nx, ny = math.cos(a), math.sin(a)
    hl = width * 2.6 * head   # head length
    hw = width * 1.7 * head   # head half-width
    tip = (ex + tx * hl, ey + ty * hl)
    b1 = (ex + nx * hw, ey + ny * hw)
    b2 = (ex - nx * hw, ey - ny * hw)
    d.polygon([tip, b1, b2], fill=color)


def make_mark(size=240, ink=INK, ring=AMBER) -> Image.Image:
    S = size * SS
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx = cy = S / 2
    r = S * 0.40
    w = int(S * 0.052)
    # closed-loop ring with a gap + arrowhead (≈300° sweep)
    _ring_arrow(d, cx, cy, r, w, ring, start_deg=-58, end_deg=212)
    # bold F, optically centred
    f = ImageFont.truetype(LATO_BLACK, int(S * 0.46))
    tb = d.textbbox((0, 0), "F", font=f)
    fw, fh = tb[2] - tb[0], tb[3] - tb[1]
    d.text((cx - fw / 2 - tb[0], cy - fh / 2 - tb[1]), "F", font=f, fill=ink)
    return img.resize((size, size), Image.LANCZOS)


def make_lockup(h=240) -> Image.Image:
    mark = make_mark(h)
    f = ImageFont.truetype(LATO_BLACK, int(h * 0.58))
    tmp = Image.new("RGBA", (10, 10))
    td = ImageDraw.Draw(tmp)
    tb = td.textbbox((0, 0), "Forge", font=f)
    tw = tb[2] - tb[0]
    gap = int(h * 0.18)
    W = h + gap + tw + int(h * 0.06)
    img = Image.new("RGBA", (W, h), (0, 0, 0, 0))
    img.alpha_composite(mark, (0, 0))
    d = ImageDraw.Draw(img)
    d.text((h + gap - tb[0], h / 2 - (tb[3] - tb[1]) / 2 - tb[1]), "Forge", font=f, fill=INK)
    return img


def main():
    mark = make_mark(240)
    mark.save(HERE / "forge_logo_mark.png")
    mark.convert("RGBA").save(HERE / "forge_logo.pdf")
    # white-on-dark variant for the video (amber F so it shows on dark)
    make_mark(240, ink=AMBER_HI, ring=AMBER).save(HERE / "forge_logo_dark.png")
    make_lockup(240).save(HERE / "forge_logo_lockup.png")
    print("saved forge_logo_mark.png / .pdf / _dark.png / _lockup.png")


if __name__ == "__main__":
    main()
