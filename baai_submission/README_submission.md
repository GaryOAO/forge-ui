# Forge — BAAI Agent4S Challenge 2026 Submission

> A Fully Automated Research System with Closed-Loop Adversarial Review and Honest Limitation Reporting

## TL;DR

Most "AI scientist" agents treat adversarial review as a **terminal gate** — when an audit detects a problem, the run halts. Forge **closes the loop**: audit verdicts become structured `revision_hint`s, a dedicated **P5b Revision phase** patches `paper.tex`, and the system re-audits. When the budget is exhausted, it degrades to an **`accept_with_limitations`** mode that emits a verifiable `\section{Limitations}` — every bullet traceable to a specific audit hint.

In a real 50-minute, $0.10 end-to-end run on a deliberately under-powered topic, Forge identified **12 specific weaknesses** in its own paper, refused to silently publish, and produced a paper with an audit-grounded Limitations section.

## What's in this submission

| File | What |
|------|------|
| `paper/main.pdf` | 9-page technical report (ICLR-style, ready for Overleaf) |
| `paper/main.tex` | Source for the above |
| `figures/fig1_pipeline.pdf` | Pipeline + Revision Loop diagram (TikZ) |
| `figures/fig2_ui_full.png` | Real UI screenshot of the case-study run |
| `figures/fig3_limitations_mapping.pdf` | Each Limitations bullet → audit hint table |
| `poster/poster.pdf` | A0 portrait poster |
| `data/run_summary.md` | Numerical details of the case-study run for reviewers |
| `video/script.md` | Demo video script (90–120s) |

## Reproducing the case study

```bash
# 1. Clone ZAR + Forge
git clone https://github.com/<TBD>/zhiyuan_auto_research.git
git clone https://github.com/<TBD>/Forge.git
cd zhiyuan_auto_research
pip install -e .

# 2. Configure provider (Ark coding/v3 supports deepseek + glm + kimi + doubao with one key)
echo 'ARK_API_KEY=<your key>' >> .env
echo 'ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/coding/v3' >> .env

# 3. Run with LLM I/O capture enabled
ZAR_CAPTURE_LLM_IO=1 \
  LLM_PROVIDER=ark \
  LLM_MODEL_PRO=deepseek-v4-pro \
  CRITIC_PROVIDER=ark \
  CRITIC_MODEL=glm-5.1 \
  python -m src.run go \
    --topic "warmup-cosine ablation for InfoNCE temperature on CIFAR-10 ResNet-18" \
    --venue neurips_2026_ws \
    --domain ml \
    --effort lite

# 4. (Optional) Watch in browser
cd ../Forge
ZAR_ROOT=/path/to/zhiyuan_auto_research PORT=18910 node server.js
# open http://127.0.0.1:18910
```

Expected outcome: ~50 min wall-clock, ~140k tokens (~$0.10), 8 phases (P1–P6 + audit + p5b\_revision), revision-pill `↻ 2/1 · accept with limitations` in the UI, `paper.pdf` containing a 12-bullet `\section{Limitations}`.

## Key files in the codebase

- `src/phases/p5b_revision.py` — the Revision Phase (the new contribution)
- `src/phases/p5b_revision.py::collect_revision_hints` — aggregates verdicts from all 5 audits + P6 review into the unified `revision_hint` schema
- `src/orchestrator.py::run_pipeline` — the closed loop (search `while True:` after the audit chain)
- `src/audit/` — 5 audit modules (each a ~150-line Python class)
- `prompts/p5b_revision/system.md` — the rules the P5b LLM must follow (never invent evidence, never change a number, accept-with-limitations bullets must trace to hints)
- `public/app.js` + `public/styles.css` — Forge frontend (chat timeline, drawer, status bar)

## Tests

- `tests/unit/test_revision_hints.py` — 9 tests covering hint extraction from each audit type
- `tests/unit/test_llm_io_capture.py` — 8 tests for env-gated LLM I/O capture
- `tests/server.test.mjs` — 17 Forge API contract tests (run with `node --test`)
- All passing: 133 Python + 17 Node

## Team

Anonymous Authors  ·  Contact: `anonymous@baai.org`

## License

Apache-2.0 (code) · CC-BY 4.0 (paper, poster)
