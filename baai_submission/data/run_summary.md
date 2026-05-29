# E2E Run Summary — for paper Case Study

## Run identity
- run_id: `20260529-003346`
- topic: warmup-cosine ablation for InfoNCE temperature on CIFAR-10 ResNet-18
- venue: neurips_2026_ws · domain: ml · effort: lite
- LLM: ark provider · primary=deepseek-v4-pro · critic=glm-5.1
- total wall-clock: ~50 min · cost: $0.10 · tokens: 139,559
- 158 events in events.jsonl

## Phase breakdown

| Phase | Attempts | Duration | Tokens |
|-------|----------|----------|--------|
| P1 ideation     | 1 | 59.5s  | 3,513  |
| P2 litreview    | 1 | 244.0s | 16,537 |
| P3 expdesign    | 1 | 76.5s  | 8,455  |
| P4 execution    | **3 (self-heal)** | 416.6s | 33,023 |
| P5 writing      | 1 | 364.3s | 14,381 |
| **P5b revision**| **2 (round 1 revise + round 2 accept_with_limitations)** | 364.6s | **27,388** |
| P6 review       | 3 (across 2 revision rounds) | 254.8s | 36,262 |
| 5 audits × 2 rounds (DV+CE+PCA+CA+KA) | 10 | 658.7s | (tokens billed to audit-llm) |

## Revision Loop trajectory

### Round 0 (initial audit)
- domain_verifier: PASS
- claim_evidence: **FAIL** (12/22 supported, 54.5%)
- paper_claim_audit: PASS (26 claims, all numbers match metrics.json)
- citation_audit: WARN (15 cites all-OK but flagged)
- kill_argument: **FAIL** (6 atomic points, scope overclaim + non-discriminative metrics + n_seeds insufficient)
- P6 review avg: **2.00 / 5** (recommendation: reject)
- → **12 blocking hints collected** by `collect_revision_hints()`

### P5b — Round 1 (mode=revise)
- LLM patched paper.tex: claims 22→23 (narrative narrowed in abstract, scope language softened)

### Round 1 (re-audit)
- domain_verifier: PASS (deterministic, re-run)
- claim_evidence: **FAIL** (11/23 supported, 47.8% — **worse** than before because narrative cuts didn't reach unsupported claims while total grew)
- paper_claim_audit: PASS (25 claims, still all match)
- citation_audit: **PASS** (upgraded from WARN — P5b fixed bibitem ordering)
- kill_argument: **FAIL** (same 6 atomic, only one downgraded severity)
- P6 review avg: **2.17 / 5** (slight improvement but still reject; methodological_rigor=1)
- → **max_revision_rounds=1 exhausted** → downgrade to accept_with_limitations

### P5b — Round 2 (mode=accept_with_limitations)
- LLM produced `\section{Limitations}` with 12 bullets
- abstract amended: "We discuss the limitations of this study and caution against drawing broader conclusions"
- introduction softened: "In this preliminary study", "we find no significant differences but the experiment is too limited to draw general conclusions"
- conclusion: "this negative result does not inform the potential of temperature scheduling in more realistic settings"

## Audit hints → §Limitations mapping (Fig 3 source)

12 bullets in `\section{Limitations}`, **every bullet traces to a specific audit hint**:

| § Limitations bullet | Source audit | Issue verbatim |
|----------------------|--------------|----------------|
| Scale | kill_argument (critical) | "5 epochs, 64-dim synthetic data, 2-layer MLP — too minimal" |
| Metric saturation | kill_argument (critical) | "Alignment saturates at ~0.995, non-discriminative" |
| Statistical power | kill_argument (major) | "diffs within 1 SD ~2.7%, only 3 seeds" |
| Uninformative null | kill_argument (critical) | derived from negative-result attack |
| Limited contribution | kill_argument (major) | scope-of-contribution attack |
| Lack of actionable knowledge | kill_argument (minor) | "no concrete recommendations" |
| **Claim support** | **claim_evidence** | **"48% of claims supported"** (numeric value from claim_evidence_v2 support_ratio) |
| Evidence relevance | p6_review (evidence_relevance=2) | review dimension score |
| Falsifiability | p6_review (falsifiability=2) | review dimension score |
| Argument coherence | p6_review (argument_coherence=2) | review dimension score |
| Methodological rigor | p6_review (methodological_rigor=1) | **lowest** review score |
| Lack of diagnostic insight | derived from rigor=1 + kill_argument | composite |

**Zero fabricated content** — LLM is constrained by `system.md` to only reference issues raised by the audit chain.

## Final state
- run.status: needs_attention (cautions present)
- pipeline: P1-P6 + audit + p5b_revision all "passed" or "blocked" (audit blocked, then released)
- final_state.revision_rounds_used: 2 (max_rounds 1)
- accept_with_limitations: true
- paper.pdf: compiled successfully (latex rc=0)

## Generated LLM call captures (D1)
```
p1_ideation/_llm_calls/0000.json     # ideation
p2_litreview/_llm_calls/0000.json    # synthesis LLM (after retrieve)
p3_expdesign/_llm_calls/0000.json    # spec design
p4_execution/_llm_calls/0000.json    # codegen attempt 1
p4_execution/_llm_calls/0001.json    # codegen attempt 2 (after rc=1 fail)
p4_execution/_llm_calls/0002.json    # codegen attempt 3 (success)
p5_writing/_llm_calls/0000.json      # paper draft
p5b_revision/_llm_calls/0000.json    # revise mode
p5b_revision/_llm_calls/0001.json    # accept_with_limitations mode
```
9 captures total — each contains full system + user prompts + output text + tokens + duration.
