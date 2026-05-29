#!/usr/bin/env python3
"""Drive Forge UI in Xvfb at 4K @60fps with 2x device scale (UI elements physically 2x).

The trick: Forge UI was designed for 1920x1080 CSS viewport. To make it
fill a 4K (3840x2160) screen with crisp/large elements, we set:
  - Xvfb screen   = 3840x2160
  - Chrome viewport (CSS) = 1920x1080
  - device_scale_factor = 2 (so 1 CSS px = 2 physical px)
  → UI elements render twice as large on the 4K screen.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).parent.resolve()
OUT_DIR = HERE / "raw_record"
OUT_DIR.mkdir(exist_ok=True)
RAW_MP4 = OUT_DIR / "demo_raw_4k60.mp4"
SECTIONS_JSON = OUT_DIR / "sections.json"

DISPLAY = ":99"
# Physical screen (Xvfb) is 4K
SCR_W, SCR_H = 3840, 2160
# CSS viewport is 1080p — device_scale_factor=2 fills the screen at 2x resolution
CSS_W, CSS_H = 1920, 1080
FPS = 60

BASE = "http://127.0.0.1:18910"
RUN_ID = "20260529-135714"

sections: list[dict] = []
_t0 = 0.0


def now(): return time.monotonic() - _t0


def section(name, hint=""):
    t = now()
    s = {"name": name, "start_s": t, "hint": hint}
    sections.append(s)
    print(f"[{t:6.2f}s] >>> {name} :: {hint}", flush=True)


def end_section():
    if sections: sections[-1]["end_s"] = now()


def wait(s): time.sleep(s)


def main():
    global _t0
    print(f"[1] Launching Xvfb :99 @ {SCR_W}x{SCR_H} ...", flush=True)
    xvfb = subprocess.Popen(
        ["Xvfb", DISPLAY, "-screen", "0", f"{SCR_W}x{SCR_H}x24", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    env = os.environ.copy()
    env["DISPLAY"] = DISPLAY

    print(f"[2] Starting ffmpeg x11grab @ {SCR_W}x{SCR_H} {FPS}fps ...", flush=True)
    ffmpeg = subprocess.Popen(
        ["ffmpeg", "-y", "-loglevel", "warning",
         "-f", "x11grab", "-video_size", f"{SCR_W}x{SCR_H}",
         "-framerate", str(FPS), "-i", DISPLAY + ".0",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
         "-crf", "18",
         str(RAW_MP4)],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    time.sleep(1.0)
    _t0 = time.monotonic()

    try:
        with sync_playwright() as p:
            print(f"[3] Launching Chromium with --force-device-scale-factor=2 ...", flush=True)
            browser = p.chromium.launch(
                headless=False,
                args=[
                    "--no-sandbox", "--disable-dev-shm-usage",
                    f"--window-size={SCR_W},{SCR_H}",
                    "--window-position=0,0",
                    "--start-maximized",
                    "--disable-extensions",
                    "--disable-features=Translate,TranslateUI",
                    "--no-default-browser-check",
                    "--disable-translate",
                    "--lang=en-US",
                    "--force-device-scale-factor=2",  # UI elements 2x physical
                ], env=env,
            )
            ctx = browser.new_context(viewport={"width": CSS_W, "height": CSS_H},
                                      device_scale_factor=2)
            page = ctx.new_page()

            section("idle_title", "Forge UI cold start")
            page.goto(BASE, wait_until="domcontentloaded", timeout=20000)
            wait(2.5)

            section("open_run", "Open the full-scale GPU run")
            page.evaluate(f'() => {{ const el = document.querySelector("[data-run-id=\\"{RUN_ID}\\"]"); if (el) el.click(); }}')
            wait(3.5)

            section("hero_pill", "Hero: accept-with-limitations after retrain")
            page.evaluate(
                "() => { window.scrollTo({top: 0, behavior: 'instant'}); "
                "const el = [...document.querySelectorAll('.status-pill')]"
                ".find(p => p.textContent.toLowerCase().includes('accept'));"
                "if (el) el.scrollIntoView({block:'center', behavior:'instant'}); }"
            )
            wait(3.5)

            section("scroll_timeline", "Scroll the two-level loop timeline")
            for y in (180, 380, 580, 780, 980, 1180, 980):
                page.evaluate(f"() => window.scrollTo({{top: {y}, behavior: 'instant'}});")
                wait(0.7)
            wait(1.0)

            section("expand_audit", "Expand Audit · five cross-vendor audits")
            page.evaluate("() => { const a = document.querySelector('[data-phase-id=\"audit\"]'); if (a) a.scrollIntoView({block:'start', behavior:'instant'}); }")
            wait(0.8)
            page.evaluate("() => { const h = document.querySelector('[data-phase-id=\"audit\"] .chat-phase-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); }")
            wait(2.0)

            section("audit_rows", "Four PASS, Kill-Argument FAIL")
            wait(3.5)

            section("read_kill_argument", "Raw kill_argument.json — the attack")
            page.goto(f"{BASE}/api/runs/{RUN_ID}/artifacts/audits/kill_argument.json",
                      wait_until="domcontentloaded")
            wait(2.0)
            for off in (200, 500, 900, 1300):
                page.evaluate(f"() => window.scrollTo({{top: {off}, behavior: 'instant'}});")
                wait(0.95)
            wait(0.6)
            page.goto(BASE, wait_until="domcontentloaded")
            wait(0.8)
            page.evaluate(f'() => {{ const el = document.querySelector("[data-run-id=\\"{RUN_ID}\\"]"); if (el) el.click(); }}')
            wait(1.8)

            section("retrain_files", "Open the Retrain phase files")
            page.evaluate("() => { const p = document.querySelector('[data-phase-id=\"retrain\"]'); if (p) p.scrollIntoView({block:'center', behavior:'instant'}); }")
            wait(0.8)
            page.evaluate("() => { const b = document.querySelector('[data-phase-id=\"retrain\"] .chat-phase-files-btn'); if (b) b.click(); }")
            wait(2.0)
            page.evaluate("() => { const r = [...document.querySelectorAll('.file-row')].find(r => r.textContent.includes('retrain_log')); if (r) r.click(); }")
            wait(2.0)

            section("read_retrain_log", "before 87.9% → after 75.9% (mechanism harmful)")
            for off in (0, 250, 500, 750, 1000):
                page.evaluate(f"() => {{ const c = document.querySelector('.drawer-code'); if (c) c.scrollTop = {off}; }}")
                wait(1.3)
            page.evaluate("() => { document.querySelector('.drawer-overlay')?.click(); document.querySelector('.drawer-back')?.click(); }")
            wait(0.8)

            section("expand_retrain", "Retrain phase: self-healed 2 attempts")
            page.evaluate("() => { const p = document.querySelector('[data-phase-id=\"retrain\"]'); if (p) p.scrollIntoView({block:'center', behavior:'instant'}); }")
            wait(0.6)
            page.evaluate("() => { const h = document.querySelector('[data-phase-id=\"retrain\"] .chat-phase-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); }")
            wait(2.0)

            section("retrain_llm", "Open the code-modification LLM call")
            page.evaluate("() => { const card = [...document.querySelectorAll('[data-phase-id=\"retrain\"] .tool-call')].find(c => c.textContent.includes('LLM')); if (card) card.click(); }")
            wait(2.5)
            for off in (0, 500, 1100, 1700, 2300):
                page.evaluate(f"() => {{ document.querySelectorAll('.drawer-code').forEach(c => c.scrollTop = {off}); }}")
                wait(1.1)
            page.evaluate("() => { document.querySelector('.drawer-back')?.click(); document.querySelector('.drawer-overlay')?.click(); }")
            wait(0.8)

            section("open_paper_tex", "Open the re-written paper.tex")
            page.evaluate("() => { const p = document.querySelector('[data-phase-id=\"p5b_revision\"]'); if (p) p.scrollIntoView({block:'center', behavior:'instant'}); }")
            wait(0.6)
            page.evaluate("() => { const b = document.querySelector('[data-phase-id=\"p5b_revision\"] .chat-phase-files-btn'); if (b) b.click(); }")
            wait(1.8)
            page.evaluate(
                "() => { const r = [...document.querySelectorAll('.file-row')].find(r => r.textContent.trim().startsWith('paper.tex')); if (r) r.click(); else { const r2 = [...document.querySelectorAll('.file-row')].find(r => r.textContent.includes('paper.tex')); if (r2) r2.click(); } }"
            )
            wait(1.5)

            section("scroll_limitations", "§Limitations — every bullet ← an audit hint")
            page.evaluate(
                "() => { const c = document.querySelector('.drawer-code');"
                "if (!c) return; const txt = c.textContent;"
                "const idx = txt.indexOf('Limitations');"
                "if (idx > 0) { const lines = txt.slice(0, idx).split('\\n').length;"
                "c.scrollTop = Math.max(0, (lines - 4) * 18); } }"
            )
            wait(2.0)
            for _ in range(6):
                page.evaluate("() => { const c = document.querySelector('.drawer-code'); if (c) c.scrollTop = c.scrollTop + 80; }")
                wait(0.7)
            wait(0.8)
            page.evaluate("() => { document.querySelector('.drawer-back')?.click(); document.querySelector('.drawer-overlay')?.click(); }")
            wait(0.6)

            section("final_hero", "Final hero")
            page.evaluate("() => { window.scrollTo({top: 0, behavior: 'instant'}); }")
            wait(3.0)

            end_section()
            section("done")
            wait(0.5)
            browser.close()
            ctx.close()
    finally:
        print("[4] Stopping ffmpeg ...", flush=True)
        ffmpeg.send_signal(signal.SIGINT)
        try: ffmpeg.wait(timeout=20)
        except subprocess.TimeoutExpired: ffmpeg.kill()
        xvfb.send_signal(signal.SIGTERM)
        try: xvfb.wait(timeout=5)
        except subprocess.TimeoutExpired: xvfb.kill()

    SECTIONS_JSON.write_text(json.dumps(sections, indent=2))
    print(f"\n[done] raw: {RAW_MP4} ({RAW_MP4.stat().st_size // 1024 // 1024} MB)")
    print(f"       sections: {SECTIONS_JSON}")
    print(f"       total: {now():.1f}s")


if __name__ == "__main__":
    main()
