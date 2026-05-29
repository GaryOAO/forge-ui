#!/usr/bin/env python3
"""Forge demo v7 — real screencast + TTS + bilingual captions.

Pipeline:
  1. Use cropped Xvfb recording (raw_record/demo_cropped.mp4).
  2. Read sections.json to know what's on screen when.
  3. Generate per-section TTS (English) + per-section caption text (EN + ZH).
  4. Slow each section to fit the TTS duration (setpts filter).
  5. Overlay an animated subtitle band burned in per section.
  6. Add intro (Forge title) + outro (numbers + CTA) cards.
  7. Concatenate with crossfade.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
import urllib.request
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent.resolve()
RAW = HERE / "raw_record" / "demo_cropped_4k60.mp4"
SECTIONS = HERE / "raw_record" / "sections.json"
OUT_DIR = HERE / "out_v10"
OUT_DIR.mkdir(exist_ok=True)
TTS_CACHE = HERE / "tts_cache"
TTS_CACHE.mkdir(exist_ok=True)
OUT = HERE / "demo_v10.mp4"

# 4K @ 60 fps; recorded UI was DSF=2 so on-screen pixels are physical-2x
W, H = 3840, 2160
FPS = 60
XFADE = 0.5

LATO_BLACK = "/usr/share/fonts/truetype/lato/Lato-Black.ttf"
LATO_BOLD  = "/usr/share/fonts/truetype/lato/Lato-Bold.ttf"
LATO_REG   = "/usr/share/fonts/truetype/lato/Lato-Regular.ttf"
LATO_LIGHT = "/usr/share/fonts/truetype/lato/Lato-Light.ttf"
LATO_THIN  = "/usr/share/fonts/truetype/lato/Lato-Hairline.ttf"
CJK_REG    = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
CJK_BOLD   = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"

BG = (8, 8, 12); FG = (255, 255, 255); DIM = (140, 140, 150); DIM2 = (95, 95, 105)
AMBER = (246, 193, 119); RED = (255, 80, 80); GREEN = (130, 220, 150); CYAN = (120, 220, 220)


def f_black(s): return ImageFont.truetype(LATO_BLACK, s)
def f_bold(s):  return ImageFont.truetype(LATO_BOLD, s)
def f_reg(s):   return ImageFont.truetype(LATO_REG, s)
def f_light(s): return ImageFont.truetype(LATO_LIGHT, s)
def f_thin(s):  return ImageFont.truetype(LATO_THIN, s)
def f_cjk(s, bold=False): return ImageFont.truetype(CJK_BOLD if bold else CJK_REG, s)


# Forge logo marks (rendered by figures/forge_logo.py)
_LOGO_DIR = HERE.parent / "figures"
_LOGO_LIGHT = _LOGO_DIR / "forge_logo_mark.png"   # dark F + amber ring (for white UI)
_LOGO_DARK = _LOGO_DIR / "forge_logo_dark.png"    # amber F + amber ring (for dark cards)


def _paste_logo(img: Image.Image, dark_bg: bool, h: int = 86, margin: int = 56) -> None:
    """Paste the Forge logo mark into the top-right corner of an RGBA image."""
    src = _LOGO_DARK if dark_bg else _LOGO_LIGHT
    if not src.exists():
        return
    lg = Image.open(src).convert("RGBA")
    w = int(lg.width * h / lg.height)
    lg = lg.resize((w, h), Image.LANCZOS)
    img.alpha_composite(lg, (img.width - w - margin, margin))


# ============ TTS ============

TTS_API = "https://openspeech.bytedance.com/api/v3/tts/unidirectional"
TTS_KEY = os.environ.get("DOUBAO_API_KEY")  # set DOUBAO_API_KEY in your env; never hard-code
TTS_RES = "seed-tts-2.0"
TTS_SPEAKER = "zh_female_vv_uranus_bigtts"
TTS_MODEL = "seed-tts-2.0-expressive"


def tts(text: str, name: str, speed: int = 15) -> Path:
    h = hashlib.sha1(f"v7|{name}|{speed}|{text}".encode("utf-8")).hexdigest()[:12]
    cached = TTS_CACHE / f"v7_{name}_{h}.mp3"
    if cached.exists():
        return cached
    payload = {
        "user": {"uid": "forge_v7"},
        "event": 100,
        "req_params": {
            "text": text, "speaker": TTS_SPEAKER, "model": TTS_MODEL,
            "audio_params": {
                "format": "mp3", "sample_rate": 24000,
                "bit_rate": 96000, "speech_rate": speed,
            },
            "additions": json.dumps({"explicit_language": "en"}),
        },
    }
    req = urllib.request.Request(
        TTS_API, data=json.dumps(payload).encode("utf-8"),
        headers={"X-Api-Key": TTS_KEY, "X-Api-Resource-Id": TTS_RES,
                 "Content-Type": "application/json"}, method="POST",
    )
    print(f"  TTS [{name}] {text[:46]!r:60}", flush=True)
    chunks = []
    with urllib.request.urlopen(req, timeout=60) as r:
        for raw in r:
            line = raw.decode("utf-8").strip()
            if not line: continue
            try: d = json.loads(line)
            except json.JSONDecodeError: continue
            if d.get("code") not in (0, 20000000, None):
                raise RuntimeError(f"TTS fail: {d!r}")
            if d.get("data"):
                chunks.append(base64.b64decode(d["data"]))
    if not chunks: raise RuntimeError(f"TTS empty: {name}")
    cached.write_bytes(b"".join(chunks))
    return cached


def audio_dur(p: Path) -> float:
    return float(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(p)],
        check=True, capture_output=True, text=True).stdout.strip())


def video_dur(p: Path) -> float:
    return audio_dur(p)


# ============ CAPTION OVERLAY PNG ============

def _wrap(text: str, fnt: ImageFont.FreeTypeFont, max_w: int) -> list[str]:
    """Wrap text to fit max_w pixels."""
    if not text: return []
    words = text.split()
    if not words: return []
    # For CJK (Chinese): wrap by character since no spaces
    if any('一' <= ch <= '鿿' for ch in text):
        lines = []
        cur = ""
        for ch in text:
            test = cur + ch
            if fnt.getlength(test) <= max_w or not cur:
                cur = test
            else:
                lines.append(cur)
                cur = ch
        if cur: lines.append(cur)
        return lines
    # English: wrap by word
    lines = []
    cur = ""
    for w in words:
        test = (cur + " " + w).strip()
        if fnt.getlength(test) <= max_w or not cur:
            cur = test
        else:
            lines.append(cur)
            cur = w
    if cur: lines.append(cur)
    return lines


def make_caption_png(en: str, zh: str, header: str, dst: Path) -> None:
    """Movie-style centered subtitle: EN on top, ZH below, with word wrap.
    Renders a 1920x1080 transparent PNG with bottom subtitle band."""
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if not (en or zh):
        _paste_logo(img, dark_bg=False)
        img.save(dst, "PNG"); return

    # Word wrap
    f_en = f_bold(60)
    f_zh = f_cjk(54, bold=False)
    en_lines = _wrap(en, f_en, W - 480) if en else []
    zh_lines = _wrap(zh, f_zh, W - 480) if zh else []
    n_en = len(en_lines)
    n_zh = len(zh_lines)
    en_h = n_en * 80
    zh_h = n_zh * 76
    gap = 24 if (n_en and n_zh) else 0
    text_h = en_h + gap + zh_h
    band_h = max(360, text_h + 110)  # padding around text

    # Gradient band background (movie-style: subtle dark band)
    grad = Image.new("RGBA", (W, band_h), (0, 0, 0, 0))
    g = ImageDraw.Draw(grad)
    for yy in range(band_h):
        alpha = int(195 * (yy / band_h) ** 0.5)
        g.rectangle([(0, yy), (W, yy + 1)], fill=(0, 0, 0, alpha))
    img.alpha_composite(grad, (0, H - band_h))

    d = ImageDraw.Draw(img)
    # Total text block starts at:
    y_start = H - band_h + (band_h - text_h) // 2 - 8
    # Draw EN lines (centered, white bold)
    yy = y_start
    for line in en_lines:
        d.text((W // 2, yy + 40), line, fill=FG + (255,), font=f_en, anchor="mm")
        yy += 80
    if n_en and n_zh:
        yy += gap
    # Draw ZH lines (centered, dim)
    for line in zh_lines:
        d.text((W // 2, yy + 38), line, fill=(220, 220, 220, 235), font=f_zh, anchor="mm")
        yy += 76

    # Optional header at top-left
    if header:
        d.text((120, 130), header, fill=AMBER + (255,), font=f_bold(44), anchor="lm")
    # Brand logo top-right (dark F + amber ring, reads on the white UI)
    _paste_logo(img, dark_bg=False)
    img.save(dst, "PNG", optimize=True)


# ============ STATIC CARDS ============

def base_dark():
    return Image.new("RGB", (W, H), BG)


def make_title_card(dst: Path) -> None:
    img = base_dark().convert("RGBA")
    d = ImageDraw.Draw(img)
    # big logo mark above the wordmark
    if _LOGO_DARK.exists():
        lg = Image.open(_LOGO_DARK).convert("RGBA")
        lh = 320
        lw = int(lg.width * lh / lg.height)
        lg = lg.resize((lw, lh), Image.LANCZOS)
        img.alpha_composite(lg, (W // 2 - lw // 2, H // 2 - 720))
    d.text((W // 2, H // 2 - 280), "Forge", fill=AMBER, font=f_black(440), anchor="mm")
    d.rectangle([(W // 2 - 600, H // 2 - 40), (W // 2 + 600, H // 2 - 28)], fill=AMBER)
    d.text((W // 2, H // 2 + 120),
           "Closed-loop adversarial review for AI4S",
           fill=FG, font=f_light(92), anchor="mm")
    d.text((W // 2, H // 2 + 260),
           "让 AI 自动写出诚实可信的论文",
           fill=DIM, font=f_cjk(68), anchor="mm")
    d.text((W // 2, H - 520), "BAAI Agent4S Challenge 2026",
           fill=DIM2, font=f_light(50), anchor="mm")
    d.text((W // 2, H - 430), "This report, system, and experiment were fully generated by AI",
           fill=DIM2, font=f_light(42), anchor="mm")
    img.convert("RGB").save(dst, "PNG", optimize=True)


def make_problem_card(dst: Path) -> None:
    img = base_dark()
    d = ImageDraw.Draw(img)
    d.text((W // 2, 360),  "Today's AI scientists fail in two ways",
           fill=DIM, font=f_light(70), anchor="mm")
    d.text((W // 2, 640),  "halt on audit fail.",       fill=RED, font=f_black(176), anchor="mm")
    d.text((W // 2, 900),  "Or silently publish bad claims.", fill=RED, font=f_black(144), anchor="mm")
    d.text((W // 2, 1240), "You cannot write your way out of a bad experiment.",
           fill=FG, font=f_light(68), anchor="mm")
    d.text((W // 2, 1380), "So Forge re-trains it.", fill=AMBER, font=f_bold(88), anchor="mm")
    d.text((W // 2, 1620), "实验错了，改措辞没用 —— Forge 直接改实验、重新训练",
           fill=DIM, font=f_cjk(54), anchor="mm")
    img.save(dst, "PNG", optimize=True)


def make_stat_card(dst: Path) -> None:
    img = base_dark()
    d = ImageDraw.Draw(img)
    d.text((W // 2, 270), "THE DISCOVERY", fill=GREEN, font=f_bold(60), anchor="mm")
    d.rectangle([(W // 2 - 260, 360), (W // 2 + 260, 370)], fill=GREEN)
    d.text((W // 2, 470), "Forge re-trained — and inverted its own hypothesis.",
           fill=FG, font=f_light(74), anchor="mm")
    # 4-cell 2x2 grid: centered, plenty of breathing room
    cells = [
        ("50,000",     "CIFAR-10 images, full",   W // 4,     H // 2 - 40),
        ("87.9 → 75.9", "proposed, after retrain", 3 * W // 4, H // 2 - 40),
        ("363,591",    "tokens",                  W // 4,     H // 2 + 380),
        ("7",          "audit-traced limitations", 3 * W // 4, H // 2 + 380),
    ]
    for num, lbl, cx, cy in cells:
        d.text((cx, cy), num, fill=AMBER, font=f_black(220), anchor="mm")
        d.text((cx, cy + 175), lbl, fill=DIM, font=f_light(54), anchor="mm")
    img.save(dst, "PNG", optimize=True)


# ============ CLIP HELPERS ============

def make_static_clip(img_png: Path, voice: Path, out: Path, duration: float,
                     zoom: bool = False, caption_png: Path | None = None) -> None:
    """Static image + voice over, optional zoom + caption overlay."""
    filt = [f"scale={W}:{H}:flags=lanczos"]
    if zoom:
        filt.append(f"zoompan=z='min(zoom+0.0003,1.04)'"
                    f":x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
                    f":d=1:s={W}x{H}:fps={FPS}")
    else:
        filt.append(f"fps={FPS}")
    vf = ",".join(filt)
    inputs = ["-loop", "1", "-framerate", str(FPS), "-i", str(img_png)]
    if caption_png:
        cmd = [
            "ffmpeg", "-y",
            *inputs,
            "-loop", "1", "-framerate", str(FPS), "-i", str(caption_png),
            "-i", str(voice),
            "-filter_complex",
            f"[0:v]{vf}[bg];[bg][1:v]overlay=0:0[v]",
            "-map", "[v]", "-map", "2:a",
            "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
            "-t", f"{duration:.3f}",
            str(out),
        ]
    else:
        cmd = [
            "ffmpeg", "-y", *inputs, "-i", str(voice),
            "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p",
            "-vf", vf,
            "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
            "-t", f"{duration:.3f}",
            str(out),
        ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print("static fail:", r.stderr[-600:]); raise RuntimeError("static fail")


def make_screencast_clip(raw: Path, start_s: float, end_s: float,
                         voice: Path, caption_png: Path, out: Path) -> None:
    """Take a slice of the screencast, retime to match voice duration,
    overlay caption."""
    dur_voice = audio_dur(voice)
    dur_video = max(end_s - start_s, 0.5)
    # setpts factor to stretch/shrink video to dur_voice
    pts_factor = dur_voice / dur_video
    cmd = [
        "ffmpeg", "-y",
        "-ss", f"{start_s:.3f}", "-to", f"{end_s:.3f}", "-i", str(raw),
        "-loop", "1", "-framerate", str(FPS), "-i", str(caption_png),
        "-i", str(voice),
        "-filter_complex",
        f"[0:v]setpts={pts_factor:.4f}*PTS,scale={W}:{H}:flags=lanczos,fps={FPS}[v0];"
        f"[v0][1:v]overlay=0:0[v]",
        "-map", "[v]", "-map", "2:a",
        "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-t", f"{dur_voice:.3f}",
        str(out),
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print("cast fail:", r.stderr[-700:]); raise RuntimeError("cast fail")


def xfade_concat(segs: list[Path], out: Path) -> None:
    n = len(segs)
    if n == 1:
        subprocess.run(["cp", str(segs[0]), str(out)], check=True); return
    durs = [audio_dur(p) for p in segs]
    cmd = ["ffmpeg", "-y"]
    for p in segs: cmd += ["-i", str(p)]
    vfg, afg = [], []
    cur_v, cur_a = "0:v", "0:a"
    cum = durs[0]
    for i in range(1, n):
        off = cum - XFADE
        vfg.append(f"[{cur_v}][{i}:v]xfade=transition=fade:duration={XFADE}:offset={off:.3f}[v{i}]")
        afg.append(f"[{cur_a}][{i}:a]acrossfade=d={XFADE}[a{i}]")
        cur_v, cur_a = f"v{i}", f"a{i}"
        cum += durs[i] - XFADE
    fg = ";".join(vfg + afg)
    cmd += [
        "-filter_complex", fg,
        "-map", f"[{cur_v}]", "-map", f"[{cur_a}]",
        "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        str(out),
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print("xfade fail:", r.stderr[-700:]); raise RuntimeError("xfade fail")


# ============ MAIN ============

def main() -> None:
    if not RAW.exists():
        print(f"ERROR: {RAW} not found. Run record_demo.py first.")
        return
    sections_data = json.loads(SECTIONS.read_text())
    print(f"[1/3] Loaded {len(sections_data)} sections from recording")

    prep = OUT_DIR / "prep"
    prep.mkdir(exist_ok=True)

    # ---- Intro card ----
    title_png = prep / "01_title.png";  make_title_card(title_png)
    problem_png = prep / "02_problem.png"; make_problem_card(problem_png)
    stat_png = prep / "99_stats.png"; make_stat_card(stat_png)

    # ---- Section narration (English) + bilingual captions ----
    # Map section name -> (narration_en, caption_en, caption_zh, header)
    # NAR: (narration_en for TTS, caption_en = same/condensed, caption_zh = translation, header)
    # Movie-style: captions follow what the voice says, in two languages.
    NAR = {
        "idle_title": (
            "This is Forge. One real run is loaded: a full-scale CIFAR-10 experiment on a GPU.",
            "This is Forge. One real run loaded — a full-scale CIFAR-10 GPU experiment.",
            "这是 Forge。已加载一次真实 run —— GPU 上的全量 CIFAR-10 实验。",
            "LIVE · full-scale GPU run"),
        "open_run": (
            "Forge proposed a gradient-aligned learning-rate schedule, and fine-tuned a ResNet-18 on all fifty thousand CIFAR-10 images.",
            "Forge proposed a gradient-aligned LR schedule and fine-tuned ResNet-18 on all 50,000 CIFAR-10 images.",
            "Forge 提出了一种梯度对齐的学习率调度，并在全部 5 万张 CIFAR-10 上微调 ResNet-18。",
            ""),
        "hero_pill": (
            "The badge reads: accept with limitations — but only after the system re-trained the experiment. Let's see why.",
            "The badge: accept-with-limitations — but only after Forge re-trained the experiment.",
            "徽章显示 accept-with-limitations —— 但这是在系统重新训练实验之后。我们看看为什么。",
            ""),
        "scroll_timeline": (
            "A chat-style timeline. The loop now has two levels: Audit, Review, then a Retrain arm and a Revision arm.",
            "Two-level loop: Ideation, Literature, Design, Execute, Audit, Writing, Review — then Retrain and Revision.",
            "两级闭环时间线：想法、文献、设计、执行、审计、写作、评审 —— 然后是 Retrain 和 Revision。",
            ""),
        "expand_audit": (
            "After the paper is written, five cross-vendor audits run against it.",
            "After Writing, five cross-vendor audits run against the paper.",
            "论文写完后，五个跨厂商 audit 对它逐一审查。",
            ""),
        "audit_rows": (
            "Domain, Claim-Evidence, Paper-Claim, and Citation all pass. But Kill-Argument fails: the proposed mechanism never actually fires — the experiment is the problem.",
            "Domain, Claim-Evidence, Paper-Claim, Citation: PASS. Kill-Argument: FAIL — the mechanism never fires.",
            "Domain、Claim-Evidence、Paper-Claim、Citation 全过。Kill-Argument 失败 —— 提出的机制根本没生效。",
            ""),
        "read_kill_argument": (
            "The raw verdict. The adaptive trigger is dormant, so the proposed method is numerically identical to its ablation. Hedging the wording would be dishonest.",
            "Raw verdict: the adaptive trigger is dormant — proposed is identical to the ablation. Hedging would be dishonest.",
            "原始裁决：自适应触发器处于休眠，proposed 与消融完全相同。靠改措辞糊弄是不诚实的。",
            ""),
        "retrain_files": (
            "So Forge classifies this as an experiment-level problem and opens the Retrain arm — it will modify the code and run the GPU again.",
            "Forge classifies it as experiment-level and opens the Retrain arm — modify the code, re-run the GPU.",
            "于是 Forge 判定这是实验层面的问题，进入 Retrain —— 改代码、重新跑 GPU。",
            ""),
        "read_retrain_log": (
            "Here is the proof. Before retrain, the proposed method sat at eighty-eight percent — dormant. After retrain, with the trigger calibrated to fire, accuracy collapses to seventy-six percent. The mechanism, once active, actually hurts.",
            "Before: 87.9% (dormant). After retrain (trigger fires): 75.9%. The mechanism, once active, HURTS.",
            "重训前：87.9%（休眠）。重训后（触发器真正生效）：75.9%。机制一旦激活，反而有害。",
            ""),
        "expand_retrain": (
            "And it did this autonomously. The first code attempt crashed; Forge read the stderr, fixed the bug, and re-trained — two attempts, fully self-healed.",
            "Autonomous: the first attempt crashed; Forge read stderr, fixed it, re-trained. Two attempts, self-healed.",
            "全自主：第一次尝试崩了；Forge 读取 stderr 修好后重训。两次尝试，自我修复。",
            ""),
        "retrain_llm": (
            "Every step is transparent. This is the exact LLM call that rewrote the experiment code — full prompt and output, captured.",
            "Full transparency: the exact LLM call that rewrote the experiment code — prompt and output captured.",
            "完全透明：这正是改写实验代码的那次 LLM 调用 —— 完整 prompt 与输出都被记录。",
            ""),
        "open_paper_tex": (
            "Forge then re-wrote the paper from the new numbers — honestly, as a negative result.",
            "Forge re-wrote the paper from the new numbers — honestly, as a negative result.",
            "Forge 随后基于新数字重写论文 —— 诚实地写成一个负结果。",
            ""),
        "scroll_limitations": (
            "And the Limitations section: seven bullets, every one traceable to a specific audit hint. No invented caveats — just an honest account of what one re-train could and could not establish.",
            "§Limitations: 7 bullets, each traceable to an audit hint. No invented caveats — honest by construction.",
            "§Limitations：7 条，每条都可溯源到某个 audit hint。没有编造的托辞 —— 天生诚实。",
            ""),
        "final_hero": (
            "A full-scale experiment, an inverted hypothesis, and an honestly reported negative result. This is what closing the loop looks like.",
            "Full-scale experiment · hypothesis inverted · honest negative result. This is the closed loop.",
            "全量实验 · 假设被推翻 · 诚实的负结果。这就是闭环该有的样子。",
            ""),
    }

    # ---- Render captions + TTS per section ----
    print("[2/3] TTS + caption overlays...")
    section_clips: list[tuple[str, dict]] = []
    for sec in sections_data:
        name = sec["name"]
        if name == "done": continue
        if name not in NAR: continue
        narr, en, zh, hdr = NAR[name]
        voice = tts(narr, name=name, speed=15)
        cap_png = prep / f"cap_{name}.png"
        make_caption_png(en, zh, hdr, cap_png)
        section_clips.append((name, {
            "voice": voice,
            "caption_png": cap_png,
            "start_s": sec["start_s"],
            "end_s": sec.get("end_s", sec["start_s"] + 3.0),
        }))

    # ---- Build per-section screencast clips ----
    print("[3/3] Build per-section clips + intro/outro + xfade")
    seg_dir = OUT_DIR / "segs"
    seg_dir.mkdir(exist_ok=True)
    for f in seg_dir.glob("*"): f.unlink()
    segs: list[Path] = []

    # Intro — caption matches TTS
    intro_voice = tts(
        "Forge — closed-loop adversarial review for AI for Science.",
        name="00_intro", speed=15)
    intro_dur = audio_dur(intro_voice) + 0.4
    intro_cap = prep / "cap_00_intro.png"
    make_caption_png(
        "Forge — closed-loop adversarial review for AI for Science.",
        "Forge —— 为 AI for Science 而生的闭环对抗式评审系统。",
        "", intro_cap)
    intro = seg_dir / "seg_00_intro.mp4"
    make_static_clip(title_png, intro_voice, intro, intro_dur, zoom=False, caption_png=intro_cap)
    segs.append(intro)

    # Problem brief
    prob_voice = tts(
        "Adversarial review should not just find problems. It should solve them. And some problems live in the experiment, not the prose — you cannot write your way out of a bad experiment. So Forge re-trains it.",
        name="00_problem_v10", speed=15)
    prob_dur = audio_dur(prob_voice) + 0.4
    prob_cap = prep / "cap_00_problem.png"
    make_caption_png(
        "Some problems live in the experiment, not the prose. You cannot write your way out of a bad experiment — so Forge re-trains it.",
        "有些问题出在实验里，不在文字上。实验错了，改措辞没用 —— 所以 Forge 直接重新训练。",
        "", prob_cap)
    prob = seg_dir / "seg_01_problem.mp4"
    make_static_clip(problem_png, prob_voice, prob, prob_dur, zoom=False, caption_png=prob_cap)
    segs.append(prob)

    # Real screencast per-section
    for i, (name, meta) in enumerate(section_clips):
        out = seg_dir / f"seg_{i+2:02d}_{name}.mp4"
        try:
            make_screencast_clip(RAW, meta["start_s"], meta["end_s"],
                                 meta["voice"], meta["caption_png"], out)
            segs.append(out)
        except Exception as e:
            print(f"  WARN {name}: {e}")

    # Outro
    outro_voice = tts(
        "Full CIFAR-10. A re-train that inverted the hypothesis. Three hundred sixty thousand tokens, and seven honest, audit-traced limitations. Forge — where the loop actually closes.",
        name="99_outro_v10", speed=15)
    outro_dur = audio_dur(outro_voice) + 0.5
    outro_cap = prep / "cap_99_outro.png"
    make_caption_png(
        "Full CIFAR-10. A re-train that inverted the hypothesis. 363K tokens, 7 honest audit-traced limitations.",
        "全量 CIFAR-10。一次推翻假设的重训。36 万 token，7 条可溯源的诚实 limitations。",
        "", outro_cap)
    outro = seg_dir / "seg_99_outro.mp4"
    make_static_clip(stat_png, outro_voice, outro, outro_dur, zoom=False, caption_png=outro_cap)
    segs.append(outro)

    print(f"  → concat {len(segs)} clips with xfade")
    xfade_concat(segs, OUT)
    info = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration,size",
         "-of", "default=noprint_wrappers=1", str(OUT)],
        capture_output=True, text=True)
    print("=" * 50)
    print(f"Output: {OUT}")
    print(info.stdout)


if __name__ == "__main__":
    main()
