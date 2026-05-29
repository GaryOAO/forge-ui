# Forge

> **Closed-Loop Adversarial Review for AI4S.**
> Find problems → fix the paper → honestly report what remains.

[![BAAI Agent4S](https://img.shields.io/badge/BAAI-Agent4S_Challenge_2026-9A6700)](https://baai.org/)
[![Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue)](LICENSE)

Forge is a fully automated research agent that turns adversarial review into a
**closed loop**: when any of five independent audits (domain verifier, claim–evidence,
paper-claim, citation, kill-argument) plus 6-dim peer review flag blocking issues,
the system aggregates structured `revision_hint`s, invokes a dedicated **P5b Revision
Phase** that patches `paper.tex`, and re-audits. When the revision budget is exhausted,
Forge **degrades gracefully to `accept_with_limitations`** — emitting a verifiable
`\section{Limitations}` where every bullet traces back to a real audit verdict.

In a real 50-minute, **$0.10**, 139,559-token end-to-end run on a deliberately
under-powered topic, Forge identified **12 specific weaknesses** in its own paper,
refused to silently publish, and produced a paper with an audit-grounded Limitations
section. Every bullet was auditable. Zero fabricated content.

## Quick demo

```bash
# 1. Install
git clone https://github.com/<TBD>/Forge.git
git clone https://github.com/<TBD>/zhiyuan_auto_research.git
cd zhiyuan_auto_research && pip install -e . && cd ../Forge

# 2. Configure (Ark coding/v3 routes deepseek + glm + kimi + doubao via one key)
echo 'ARK_API_KEY=<your key>' >> ../zhiyuan_auto_research/.env

# 3. Run with LLM I/O capture
ZAR_CAPTURE_LLM_IO=1 \
LLM_PROVIDER=ark LLM_MODEL_PRO=deepseek-v4-pro \
CRITIC_PROVIDER=ark CRITIC_MODEL=glm-5.1 \
python -m src.run go \
  --topic "warmup-cosine ablation for InfoNCE temperature on CIFAR-10 ResNet-18" \
  --venue neurips_2026_ws --domain ml --effort lite

# 4. (Optional) Watch in the browser
ZAR_ROOT=/path/to/zhiyuan_auto_research PORT=18910 npm start
# open http://127.0.0.1:18910
```

Expected: ~50 min, ~140k tokens, ~$0.10, revision-pill `↻ 2/1 · accept with limitations`,
and `paper.pdf` with a 12-bullet `\section{Limitations}`.

## Architecture

```
┌──── ZAR (Python) — research pipeline ────────────────────┐
│  P1 Ideation → P2 Literature → P3 Design → P4 Execute    │
│  → P5 Writing → [Audit chain × 5] → P6 Review            │
│            ↑                                              │
│            └────── P5b Revision (NEW) ───────────────┐   │
│                    reads hints, patches paper.tex    │   │
│                                                       │   │
│  If accept_with_limitations mode: emit §Limitations  │   │
└──────────────────────────────────────────────────────┘   │
        │                                                  │
        │ events.jsonl + artifacts                         │
        ▼                                                  │
┌──── Forge (Node.js + vanilla ES) — transparent UI ──────┐│
│  Chat-style timeline · per-call drawer · CPU/MEM/GPU bar││
│  ZAR_CAPTURE_LLM_IO=1 → full LLM transcripts in drawer  ││
│  SSE live updates · 0 polling overhead                  ││
└─────────────────────────────────────────────────────────┘│
```

## Three innovations

1. **Find** — every audit produces structured `revision_hint`s (source, severity,
   target, issue, suggestion), not just PASS/FAIL.
2. **Fix** — `p5b_revision.py` consumes all hints at once with hard rules: no
   fabricated evidence, no number changes, no dropped supported claims.
3. **Honest** — when budget runs out, the system degrades to
   `accept_with_limitations` mode that emits a `\section{Limitations}` whose
   every bullet traces to a real audit verdict.

## Key files

| File | What |
|------|------|
| `src/phases/p5b_revision.py` | **The new contribution** — Revision Phase |
| `src/phases/p5b_revision.py::collect_revision_hints` | Aggregates verdicts from all 5 audits + P6 review |
| `src/orchestrator.py::run_pipeline` | The closed loop |
| `src/audit/` | 5 audit modules (~150 lines each) |
| `prompts/p5b_revision/system.md` | The rules the P5b LLM must follow |
| `public/app.js` + `public/styles.css` | Forge frontend |

## UI features

- **Chat-style timeline** (Activity tab): every phase a card, every tool call a clickable button
- **Per-call detail drawer**: full LLM prompts + outputs, search results, file content
- **Live system monitor**: CPU / MEM / GPU bars (turns amber ≥65%, red ≥85%)
- **Smart auto-title**: long topics → readable sidebar title via deterministic preprocessor
- **Pause with consequences**: confirm dialog warns GPU jobs can't resume cleanly
- **Revision pill**: `↻ 2/1 · accept with limitations` when downgrade triggered

## Tests

```bash
# Python (ZAR)
cd ../zhiyuan_auto_research
python -m pytest tests/test_smoke.py tests/unit/

# Node (Forge)
cd ../Forge
node --test tests/server.test.mjs
```

All passing: **133 Python + 17 Node**, including 9 tests for hint extraction and
8 tests for env-gated LLM I/O capture.

## License

Apache-2.0 (code) · CC-BY 4.0 (paper, poster)

---

## Forge submission to BAAI Agent4S 2026

This repository is the submission for the
[BAAI Agent4S Challenge 2026](https://baai.org/l/JHNfn).

Materials in `baai_submission/`:
- `paper/main.pdf` — 9-page technical report
- `poster/poster.pdf` — A0 portrait poster
- `video/demo.mp4` — 3-minute demo with VO and live operation animation
- `data/run_summary.md` — case-study run details for reviewers
