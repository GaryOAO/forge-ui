#!/usr/bin/env python3
"""Render Figure 1 — Forge pipeline with the two-level closed loop (LIGHT theme).

White background, dark ink, coloured accents — designed to sit cleanly inside a
white-paper PDF. The closed loop has TWO arms:
  - Retrain  (experiment-level): modify the code and re-train (loops back to Execute).
  - Revision (paper-level):      patch paper.tex for writing-level issues.
Both bounded; budgets exhausted -> Accept-with-Limitations.
"""
from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent.resolve()
OUT_PNG = HERE / "fig1_pipeline.png"
OUT_PDF = HERE / "fig1_pipeline.pdf"

W, H = 2400, 1620

LATO_BLACK = "/usr/share/fonts/truetype/lato/Lato-Black.ttf"
LATO_BOLD = "/usr/share/fonts/truetype/lato/Lato-Bold.ttf"
LATO_REG = "/usr/share/fonts/truetype/lato/Lato-Regular.ttf"
LATO_LIGHT = "/usr/share/fonts/truetype/lato/Lato-Light.ttf"

# ---- light palette ----
BG = (255, 255, 255)
INK = (28, 30, 38)
DIM = (108, 114, 126)
GRID = (198, 204, 213)
AMBER = (188, 120, 16)        # heading / accent text on white
AMBER_FILL = (255, 246, 230)
AMBER_BORD = (220, 170, 95)
RED = (206, 54, 44)
RED_FILL = (253, 235, 233)
GREEN = (34, 138, 76)
GREEN_FILL = (234, 248, 239)
NAVY = (42, 78, 184)
NAVY_FILL = (234, 240, 253)
TEAL = (18, 128, 142)
PANEL_FILL = (243, 245, 249)


def f_blk(s): return ImageFont.truetype(LATO_BLACK, s)
def f_bld(s): return ImageFont.truetype(LATO_BOLD, s)
def f_reg(s): return ImageFont.truetype(LATO_REG, s)
def f_lgt(s): return ImageFont.truetype(LATO_LIGHT, s)


def rounded(d, xy, fill, outline=None, width=3, radius=18):
    d.rounded_rectangle(xy, radius=radius, fill=fill, outline=outline, width=width)


def arrow(d, p1, p2, color, width=4, head=18):
    d.line([p1, p2], fill=color, width=width)
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    mag = (dx * dx + dy * dy) ** 0.5
    if mag == 0:
        return
    ux, uy = dx / mag, dy / mag
    px, py = -uy, ux
    tip = p2
    base = (tip[0] - ux * head, tip[1] - uy * head)
    a = (base[0] + px * head * 0.5, base[1] + py * head * 0.5)
    b = (base[0] - px * head * 0.5, base[1] - py * head * 0.5)
    d.polygon([tip, a, b], fill=color)


def dashed(d, p1, p2, color, width=4, dash=22, gap=14):
    x1, y1 = p1
    x2, y2 = p2
    dx, dy = x2 - x1, y2 - y1
    dist = (dx * dx + dy * dy) ** 0.5
    if dist == 0:
        return
    ux, uy = dx / dist, dy / dist
    t = 0.0
    while t < dist:
        sx, sy = x1 + ux * t, y1 + uy * t
        et = min(t + dash, dist)
        ex, ey = x1 + ux * et, y1 + uy * et
        d.line([(sx, sy), (ex, ey)], fill=color, width=width)
        t += dash + gap


def dpath(d, pts, color, width=5):
    for i in range(len(pts) - 1):
        dashed(d, pts[i], pts[i + 1], color, width=width)


def main():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # --- Title ---
    d.text((W // 2, 74), "Forge pipeline", fill=AMBER, font=f_blk(78), anchor="mm")
    d.text((W // 2, 146),
           "seven phases  ·  five cross-vendor audits  ·  two-level closed loop",
           fill=DIM, font=f_lgt(36), anchor="mm")

    # --- Row 1: P1..P5 linear ---
    phases = [("P1", "Ideation"), ("P2", "Literature"), ("P3", "Design"),
              ("P4", "Execute"), ("P5", "Writing")]
    box_w, box_h, gap = 290, 132, 60
    total = len(phases) * box_w + (len(phases) - 1) * gap
    start_x = (W - total) // 2
    row1_y = 300
    centers_top = []
    for i, (code, name) in enumerate(phases):
        x = start_x + i * (box_w + gap)
        rounded(d, (x, row1_y, x + box_w, row1_y + box_h), fill=PANEL_FILL, outline=GRID, width=2, radius=20)
        d.text((x + box_w // 2, row1_y + 48), name, fill=INK, font=f_bld(40), anchor="mm")
        d.text((x + box_w // 2, row1_y + 95), code, fill=DIM, font=f_reg(28), anchor="mm")
        centers_top.append((x + box_w // 2, row1_y + box_h // 2))
        if i < len(phases) - 1:
            arrow(d, (x + box_w + 8, row1_y + box_h // 2),
                  (x + box_w + gap - 12, row1_y + box_h // 2), INK, width=3, head=16)
    p4_cx = centers_top[3][0]
    p5_cx = centers_top[4][0]
    d.text((p4_cx, row1_y + box_h + 26), "self-heal on rc≠0", fill=DIM, font=f_lgt(22), anchor="mm")

    # --- Row 2: audit chain ---
    row2_y = 600
    audits = [("Domain", "Verifier"), ("Claim", "Evidence"), ("Paper", "Claim"),
              ("Citation", "Audit"), ("Kill", "Argument")]
    aw, ah, ag = 250, 122, 38
    a_total = len(audits) * aw + (len(audits) - 1) * ag
    p6_w = 200
    full = a_total + 70 + p6_w
    a_start_x = (W - full) // 2
    audit_centers = []
    for i, (a1, a2) in enumerate(audits):
        x = a_start_x + i * (aw + ag)
        rounded(d, (x, row2_y, x + aw, row2_y + ah), fill=AMBER_FILL, outline=AMBER_BORD, width=2, radius=16)
        d.text((x + aw // 2, row2_y + 44), a1, fill=AMBER, font=f_bld(32), anchor="mm")
        d.text((x + aw // 2, row2_y + 86), a2, fill=INK, font=f_reg(28), anchor="mm")
        audit_centers.append((x + aw // 2, row2_y + ah // 2))
    p6_x = a_start_x + a_total + 70
    rounded(d, (p6_x, row2_y, p6_x + p6_w, row2_y + ah), fill=NAVY_FILL, outline=NAVY, width=2, radius=16)
    d.text((p6_x + p6_w // 2, row2_y + 44), "P6", fill=TEAL, font=f_blk(40), anchor="mm")
    d.text((p6_x + p6_w // 2, row2_y + 90), "Review", fill=INK, font=f_reg(26), anchor="mm")

    bracket_y = row2_y - 34
    d.text((a_start_x + a_total // 2, bracket_y - 20), "AUDIT CHAIN (cross-vendor critic)",
           fill=DIM, font=f_bld(24), anchor="mm")
    p5_bot = (p5_cx, row1_y + box_h)
    for ac in audit_centers + [(p6_x + p6_w // 2, row2_y)]:
        d.line([p5_bot, (ac[0], row2_y - 6)], fill=GRID, width=2)

    # --- Aggregator ---
    agg_y = row2_y + ah + 70
    agg_w, agg_h = 860, 70
    agg_x = (W - agg_w) // 2
    rounded(d, (agg_x, agg_y, agg_x + agg_w, agg_y + agg_h), fill=PANEL_FILL, outline=GRID, width=2, radius=14)
    d.text((W // 2, agg_y + 35), "collect_revision_hints()   ·   classify: experimental vs writing",
           fill=INK, font=f_bld(28), anchor="mm")
    for ac in audit_centers + [(p6_x + p6_w // 2, row2_y + ah)]:
        d.line([(ac[0], row2_y + ah), (ac[0], agg_y)], fill=GRID, width=2)

    # --- Decision: blocking hints? ---
    dec_cx = W // 2
    dec_y = agg_y + agg_h + 95
    dpts = [(dec_cx, dec_y - 52), (dec_cx + 150, dec_y), (dec_cx, dec_y + 52), (dec_cx - 150, dec_y)]
    d.polygon(dpts, fill=AMBER_FILL, outline=AMBER, width=2)
    d.text((dec_cx, dec_y), "blocking\nhints?", fill=AMBER, font=f_bld(24), anchor="mm", align="center")
    d.line([(W // 2, agg_y + agg_h), (W // 2, dec_y - 54)], fill=GRID, width=2)

    # Release (right, green) — "no"
    rel_x = dec_cx + 430
    rel_w = 250
    rounded(d, (rel_x, dec_y - 46, rel_x + rel_w, dec_y + 46), fill=GREEN_FILL, outline=GREEN, width=3, radius=14)
    d.text((rel_x + rel_w // 2, dec_y), "Release", fill=GREEN, font=f_bld(34), anchor="mm")
    arrow(d, (dec_cx + 152, dec_y), (rel_x - 8, dec_y), GREEN, width=3, head=15)
    d.text(((dec_cx + 152 + rel_x) // 2, dec_y - 24), "no", fill=GREEN, font=f_bld(24), anchor="mm")

    # --- Two arms ---
    arm_y = dec_y + 200
    arm_w, arm_h = 460, 150
    retrain_cx = dec_cx - 340
    revision_cx = dec_cx + 340
    rt = (retrain_cx - arm_w // 2, arm_y - arm_h // 2, retrain_cx + arm_w // 2, arm_y + arm_h // 2)
    rounded(d, rt, fill=RED_FILL, outline=RED, width=4, radius=20)
    d.text((retrain_cx, arm_y - 34), "Retrain", fill=RED, font=f_blk(46), anchor="mm")
    d.text((retrain_cx, arm_y + 18), "modify experiment code", fill=INK, font=f_reg(26), anchor="mm")
    d.text((retrain_cx, arm_y + 50), "+ re-train  →  fresh metrics", fill=DIM, font=f_reg(24), anchor="mm")
    rv = (revision_cx - arm_w // 2, arm_y - arm_h // 2, revision_cx + arm_w // 2, arm_y + arm_h // 2)
    rounded(d, rv, fill=NAVY_FILL, outline=NAVY, width=4, radius=20)
    d.text((revision_cx, arm_y - 34), "Revision", fill=NAVY, font=f_blk(46), anchor="mm")
    d.text((revision_cx, arm_y + 18), "patch paper.tex:", fill=INK, font=f_reg(26), anchor="mm")
    d.text((revision_cx, arm_y + 50), "narrow scope / fix numbers", fill=DIM, font=f_reg(24), anchor="mm")

    arrow(d, (dec_cx - 40, dec_y + 50), (retrain_cx, arm_y - arm_h // 2 - 8), RED, width=3, head=15)
    arrow(d, (dec_cx + 40, dec_y + 50), (revision_cx, arm_y - arm_h // 2 - 8), NAVY, width=3, head=15)
    d.text((dec_cx, dec_y + 92), "yes", fill=AMBER, font=f_bld(24), anchor="mm")
    d.text((retrain_cx + 60, arm_y - arm_h // 2 - 36), "experimental", fill=RED, font=f_bld(23), anchor="mm")
    d.text((revision_cx - 30, arm_y - arm_h // 2 - 36), "writing  /  retrain spent", fill=NAVY, font=f_bld(23), anchor="mm")

    # --- Retrain loop-back: Retrain -> Execute (P4), left + top, dashed red ---
    LM = 110
    TOPY = 224
    p4_top = (p4_cx, row1_y)
    rt_left = (rt[0], arm_y)
    dpath(d, [rt_left, (LM, arm_y), (LM, TOPY), (p4_top[0], TOPY), (p4_top[0], row1_y - 6)], RED, width=5)
    arrow(d, (p4_top[0], row1_y - 26), (p4_top[0], row1_y - 4), RED, width=4, head=20)
    d.text((W // 2 - 230, TOPY - 26), "re-train  →  re-write  →  re-audit",
           fill=RED, font=f_bld(28), anchor="mm")

    # --- Revision loop-back: Revision -> audit chain (right, dashed navy) ---
    RM = W - 110
    rv_right = (rv[2], arm_y)
    audit_right = (a_start_x + full, row2_y + ah // 2)
    dpath(d, [rv_right, (RM, arm_y), (RM, audit_right[1]), (audit_right[0] + 8, audit_right[1])], NAVY, width=4)
    arrow(d, (audit_right[0] + 26, audit_right[1]), (audit_right[0] + 6, audit_right[1]), NAVY, width=4, head=18)
    d.text((RM - 150, (arm_y + audit_right[1]) // 2), "re-audit", fill=NAVY, font=f_bld(24), anchor="mm")

    # --- Accept-with-Limitations (bottom center, amber) ---
    acc_y = arm_y + arm_h // 2 + 120
    acc_w, acc_h = 720, 108
    acc_x = dec_cx - acc_w // 2
    rounded(d, (acc_x, acc_y, acc_x + acc_w, acc_y + acc_h), fill=AMBER_FILL, outline=AMBER, width=3, radius=18)
    d.text((dec_cx, acc_y + 36), "Accept-with-Limitations", fill=AMBER, font=f_bld(34), anchor="mm")
    d.text((dec_cx, acc_y + 78),
           "both budgets exhausted  →  honest §Limitations · every bullet ← an audit hint",
           fill=DIM, font=f_reg(23), anchor="mm")
    arrow(d, (retrain_cx, arm_y + arm_h // 2 + 6), (dec_cx - 140, acc_y - 6), AMBER, width=3, head=14)
    arrow(d, (revision_cx, arm_y + arm_h // 2 + 6), (dec_cx + 140, acc_y - 6), AMBER, width=3, head=14)
    d.text((dec_cx, acc_y - 36), "budget exhausted", fill=AMBER, font=f_bld(23), anchor="mm")

    img.save(OUT_PNG, "PNG", optimize=True)
    print(f"PNG saved: {OUT_PNG}")
    img.convert("RGB").save(OUT_PDF, "PDF", resolution=150)
    print(f"PDF saved: {OUT_PDF}")


if __name__ == "__main__":
    main()
