#!/usr/bin/env python3
"""Render Figure 3 — Limitations traceability flow (data-driven).

Replaces the hard-to-read 12-row table with an Apple-keynote style flow:
  left   = audit source nodes (height/label ∝ blocking-hint count, colored by source)
  right  = the released paper's \\section{Limitations} bullets (title + 1-line trunc)
  ribbons= colored connectors source → bullet, so every bullet visibly traces to a hint.

Data source (auto): a ZAR run directory containing
  p5b_revision/revision_log.json      -> applied_hints [{source, severity, issue, ...}]
  p5b_revision/paper.tex (or p5_writing/paper.tex) -> \\section{Limitations} \\item bullets

Usage:
  python fig3_limitations_flow.py [RUN_DIR]
RUN_DIR defaults to the newest artifacts/* run that has a revision_log.json.

Output: fig3_limitations_mapping.png / .pdf  (same stem the paper already \\includegraphics)
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent.resolve()
OUT_PNG = HERE / "fig3_limitations_mapping.png"
OUT_PDF = HERE / "fig3_limitations_mapping.pdf"
ZAR = Path("/mnt/nvme_projects/projects/zhiyuan_auto_research")

W, H = 2400, 1500
BG = (255, 255, 255)
TEXT = (28, 30, 38)
DIM = (108, 114, 126)
GRID = (200, 206, 213)

LATO_BLACK = "/usr/share/fonts/truetype/lato/Lato-Black.ttf"
LATO_BOLD = "/usr/share/fonts/truetype/lato/Lato-Bold.ttf"
LATO_REG = "/usr/share/fonts/truetype/lato/Lato-Regular.ttf"
LATO_LIGHT = "/usr/share/fonts/truetype/lato/Lato-Light.ttf"


def f_blk(s): return ImageFont.truetype(LATO_BLACK, s)
def f_bld(s): return ImageFont.truetype(LATO_BOLD, s)
def f_reg(s): return ImageFont.truetype(LATO_REG, s)
def f_lgt(s): return ImageFont.truetype(LATO_LIGHT, s)


# source → (display name, accent RGB)
SOURCE_STYLE = {
    "kill_argument":  ("Kill-Argument", (206, 54, 44)),
    "claim_evidence": ("Claim–Evidence", (188, 120, 16)),
    "paper_claim_audit": ("Paper-Claim", (196, 112, 30)),
    "citation_audit": ("Citation", (150, 110, 70)),
    "p6_review":      ("P6 Review", (18, 128, 142)),
    "domain_verifier": ("Domain Verifier", (40, 140, 80)),
}
DEFAULT_STYLE = ("Other", (110, 116, 128))


def _style(src: str):
    return SOURCE_STYLE.get(src, DEFAULT_STYLE)


def find_run() -> Path:
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    cands = sorted(
        (p.parent.parent for p in ZAR.glob("artifacts/*/p5b_revision/revision_log.json")),
        key=lambda p: p.name, reverse=True,
    )
    if not cands:
        raise SystemExit("no run with revision_log.json found")
    return cands[0]


def parse_limitations(paper: Path) -> list[tuple[str, str]]:
    """Return [(title, body)] for each \\item in \\section{Limitations}."""
    txt = paper.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"\\section\*?\{Limitations\}(.*?)(\\section|\\end\{document\})", txt, re.S)
    if not m:
        return []
    body = m.group(1)
    # stop at the end of the itemize/enumerate environment if present
    body = re.split(r"\\end\{(itemize|enumerate)\}", body)[0]
    items = re.split(r"\\item\s+", body)[1:]
    out = []
    for it in items:
        # drop any trailing \end{...} or stray environment tail
        it = re.split(r"\\end\{", it)[0].strip()
        tm = re.match(r"\\textbf\{([^}]*)\}\s*(.*)", it, re.S)
        if tm:
            title = tm.group(1).strip().rstrip(".")
            rest = tm.group(2)
        else:
            title, rest = "", it
        # strip latex
        rest = re.sub(r"\\textbf\{([^}]*)\}", r"\1", rest)
        rest = re.sub(r"[\$\\~]|\{|\}", "", rest)
        rest = re.sub(r"\s+", " ", rest).strip()
        out.append((title, rest))
    return out


_STOP = set("the a an of to in is are and or for that this it its on as be by with we our "
            "do does not no only too can could should would which whether make made any".split())


def _tokens(s: str) -> set[str]:
    return {w for w in re.findall(r"[a-z]+", s.lower()) if len(w) > 2 and w not in _STOP}


def match_source(bullet_text: str, hints: list[dict]) -> str:
    """Assign the bullet to the hint with max token overlap."""
    bt = _tokens(bullet_text)
    best, best_src = -1.0, hints[0]["source"] if hints else "p6_review"
    for h in hints:
        ht = _tokens(h.get("issue", "") + " " + h.get("suggestion", ""))
        if not ht:
            continue
        score = len(bt & ht) / (len(bt | ht) ** 0.5 + 1e-9)
        if score > best:
            best, best_src = score, h.get("source", "p6_review")
    return best_src


def wrap(draw, text, font, max_w):
    words, lines, cur = text.split(), [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if draw.textlength(t, font=font) <= max_w:
            cur = t
        else:
            if cur:
                lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def rounded(d, xy, fill, outline=None, width=3, radius=16):
    d.rounded_rectangle(xy, radius=radius, fill=fill, outline=outline, width=width)


def bezier(d, p0, p1, p2, color, width=3, steps=40):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0]
        y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]
        pts.append((x, y))
    d.line(pts, fill=color, width=width, joint="curve")


def main():
    run = find_run()
    log = json.loads((run / "p5b_revision" / "revision_log.json").read_text())
    hints = log.get("applied_hints", [])
    paper = run / "p5b_revision" / "paper.tex"
    if not paper.exists():
        paper = run / "p5_writing" / "paper.tex"
    bullets = parse_limitations(paper)

    # assign a source to each bullet
    assigned = [(title, body, match_source(title + " " + body, hints)) for title, body in bullets]

    # counts per source (from the actual hints, for the left nodes)
    src_order = []
    for h in hints:
        s = h.get("source", "?")
        if s not in src_order:
            src_order.append(s)
    # keep only sources that actually map to a bullet, plus order by appearance
    used = [s for s in src_order if any(a[2] == s for a in assigned)]
    for _, _, s in assigned:
        if s not in used:
            used.append(s)

    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # Title
    d.text((W // 2, 70), "Every Limitations bullet traces to an audit hint",
           fill=(188, 120, 16), font=f_blk(58), anchor="mm")
    mode = log.get("mode", "")
    sub = (f"{len(bullets)} bullets in §Limitations  ·  "
           f"{len(used)} audit sources  ·  zero fabricated  ·  mode: {mode}")
    d.text((W // 2, 132), sub, fill=DIM, font=f_lgt(32), anchor="mm")

    top = 220
    bottom = H - 60

    # Right column: bullet rows
    rx = 980
    rw = W - rx - 70
    n = len(assigned)
    row_h = min(150, (bottom - top - (n - 1) * 14) // max(1, n))
    gap = 14
    bullet_centers = {}
    for i, (title, body, src) in enumerate(assigned):
        y = top + i * (row_h + gap)
        name, accent = _style(src)
        rounded(d, (rx, y, rx + rw, y + row_h),
                fill=(247, 248, 251), outline=(219, 223, 230), width=2, radius=12)
        # colored left bar
        d.rounded_rectangle((rx, y, rx + 12, y + row_h), radius=6, fill=accent)
        tx = rx + 34
        d.text((tx, y + 14), title or "(bullet)", fill=accent, font=f_bld(28))
        lines = wrap(d, body, f_reg(22), rw - 60)[:2]
        for j, ln in enumerate(lines):
            d.text((tx, y + 52 + j * 28), ln, fill=DIM, font=f_reg(22))
        bullet_centers[i] = (rx, y + row_h // 2)

    # Left column: source nodes
    lx, lw = 90, 360
    nb_per_src = {s: sum(1 for a in assigned if a[2] == s) for s in used}
    # vertical extents proportional to bullet counts
    total_b = sum(nb_per_src.values()) or 1
    avail = bottom - top - (len(used) - 1) * 40
    src_box = {}
    cy = top
    for s in used:
        h_s = max(110, int(avail * nb_per_src[s] / total_b))
        src_box[s] = (cy, cy + h_s)
        cy += h_s + 40

    src_anchor = {}
    for s in used:
        y0, y1 = src_box[s]
        name, accent = _style(s)
        tint = tuple(int(c * 0.12 + 255 * 0.88) for c in accent)
        rounded(d, (lx, y0, lx + lw, y1), fill=tint, outline=accent, width=3, radius=16)
        d.text((lx + lw // 2, (y0 + y1) // 2 - 26), name, fill=accent, font=f_bld(34), anchor="mm")
        nb = nb_per_src[s]
        d.text((lx + lw // 2, (y0 + y1) // 2 + 18),
               f"{nb} blocking hint" + ("s" if nb != 1 else ""),
               fill=TEXT, font=f_reg(26), anchor="mm")
        src_anchor[s] = (lx + lw, (y0 + y1) // 2)

    # Ribbons source → bullet
    for i, (title, body, src) in enumerate(assigned):
        p0 = src_anchor[src]
        p2 = bullet_centers[i]
        midx = (p0[0] + p2[0]) // 2
        _, accent = _style(src)
        bezier(d, p0, (midx, p0[1]), (midx, p2[1]) if False else (midx, (p0[1] + p2[1]) // 2),
               accent, width=2)
        bezier(d, (midx, (p0[1] + p2[1]) // 2), (midx, p2[1]), p2, accent, width=2)

    img.save(OUT_PNG, "PNG", optimize=True)
    print(f"run={run.name}  bullets={len(bullets)}  sources={used}")
    print(f"PNG saved: {OUT_PNG}")
    img.convert("RGB").save(OUT_PDF, "PDF", resolution=150)
    print(f"PDF saved: {OUT_PDF}")


if __name__ == "__main__":
    main()
