#!/usr/bin/env python3
"""Figure 4 — the case-study result that the Retrain arm surfaced.

Panel A: the proposed schedule's CIFAR-10 test accuracy BEFORE retrain (the
adaptive trigger never fires -> identical to the fixed-step ablation, looks
neutral) vs AFTER retrain (trigger calibrated to fire -> accuracy collapses).
Panel B: after retrain, accuracy vs feature retention (CKA) across all methods,
showing the inversion -- the proposed method retains the MOST pretrained
structure (highest CKA) yet generalizes WORST, refuting the hypothesis that
retention helps.

Real numbers from run 20260529-135714 (full CIFAR-10, ResNet-18, 3 seeds).
"""
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager

# Try Lato for visual consistency with the other figures
for fp in ["/usr/share/fonts/truetype/lato/Lato-Regular.ttf",
           "/usr/share/fonts/truetype/lato/Lato-Bold.ttf"]:
    try:
        font_manager.fontManager.addfont(fp)
    except Exception:
        pass
plt.rcParams.update({
    "font.family": "Lato",
    "font.size": 13,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.edgecolor": "#888",
    "axes.labelcolor": "#222",
    "text.color": "#222",
    "xtick.color": "#444",
    "ytick.color": "#444",
})

AMBER = "#E8951C"
RED = "#E2483B"
NAVY = "#3A63C0"
GRAY = "#9aa0aa"
GREEN = "#3a9d5d"

# ---- real data (run 20260529-135714) ----
methods = ["ConstantLR", "Warmup→Cosine\n(strong baseline)",
           "Fixed-step\ntrigger (ablation)", "Gradient-Aligned\n(proposed)"]
acc_after = [0.8451, 0.8759, 0.8790, 0.7589]
cka_after = [0.3993, 0.1221, 0.1449, 0.4685]
colors = [GRAY, NAVY, "#7a8aa8", RED]

prop_before = 0.8790   # trigger dormant == fixed-step ablation
prop_after = 0.7589    # trigger active

fig, (axA, axB) = plt.subplots(1, 2, figsize=(11.2, 4.4))

# ===== Panel A: proposed before vs after retrain =====
bars = axA.bar(["Before retrain\n(trigger dormant)", "After retrain\n(trigger active)"],
               [prop_before, prop_after],
               color=["#b9c2d6", RED], width=0.55, edgecolor="white", linewidth=1.5)
axA.axhline(0.8759, ls="--", lw=1.3, color=NAVY, alpha=0.8)
axA.text(1.46, 0.8759 + 0.004, "strong baseline 87.6%", color=NAVY, ha="right", fontsize=11)
for b, v in zip(bars, [prop_before, prop_after]):
    axA.text(b.get_x() + b.get_width() / 2, v + 0.006, f"{v*100:.1f}%",
             ha="center", fontweight="bold", fontsize=14,
             color="#444" if v > 0.8 else RED)
axA.annotate("", xy=(1, prop_after + 0.012), xytext=(0, prop_before + 0.012),
             arrowprops=dict(arrowstyle="-|>", color=RED, lw=2.2,
                             connectionstyle="arc3,rad=-0.25"))
axA.text(0.5, 0.905, "−12.0 pts", color=RED, ha="center", fontweight="bold", fontsize=13)
axA.set_ylim(0.70, 0.93)
axA.set_ylabel("CIFAR-10 test accuracy")
axA.set_title("A.  Retrain makes the dormant mechanism\nactually fire — and it hurts",
              fontsize=13, fontweight="bold", loc="left")

# ===== Panel B: accuracy vs CKA after retrain (the inversion) =====
# per-point label offsets (pts) to avoid overlap of the two near baselines
_loff = {
    "ConstantLR": (12, 6),
    "Warmup→Cosine\n(strong baseline)": (-6, 16),
    "Fixed-step\ntrigger (ablation)": (14, -34),
    "Gradient-Aligned\n(proposed)": (12, -40),
}
for m, a, c, col in zip(methods, acc_after, cka_after, colors):
    axB.scatter(c, a, s=190, color=col, edgecolor="white", linewidth=1.5, zorder=3)
    ox, oy = _loff.get(m, (10, 8))
    axB.annotate(m, (c, a), textcoords="offset points", xytext=(ox, oy),
                 fontsize=10.5, color=col, fontweight="bold")
axB.set_xlabel("Feature retention  (CKA with pretrained model)")
axB.set_ylabel("CIFAR-10 test accuracy")
axB.set_title("B.  More retention → worse accuracy:\nthe hypothesis is inverted",
              fontsize=13, fontweight="bold", loc="left")
axB.set_xlim(0.05, 0.55)
axB.set_ylim(0.73, 0.90)
# guide arrow showing the proposed sits high-CKA / low-acc
axB.annotate("proposed retains the MOST,\ngeneralizes the LEAST",
             xy=(0.4685, 0.7589), xytext=(0.30, 0.80),
             fontsize=10.5, color=RED,
             arrowprops=dict(arrowstyle="-|>", color=RED, lw=1.8))

fig.tight_layout()
out = __file__.rsplit("/", 1)[0] + "/fig4_retrain_result"
fig.savefig(out + ".pdf", bbox_inches="tight")
fig.savefig(out + ".png", dpi=150, bbox_inches="tight")
print("saved", out + ".pdf / .png")
