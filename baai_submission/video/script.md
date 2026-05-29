# Demo Video Script — 90 seconds

**Target:** show the closed-loop adversarial review in action, with clear contrast against halt-on-fail.

**Style:** screen-recording with overlaid bilingual subtitles. Voiceover optional (BAAI accepts silent + subtitles). Recommend silent + bold subtitles for clarity.

**Recording tool:** OBS Studio / Peek / SimpleScreenRecorder. Output: 1920×1080, 30fps, mp4 (H.264).

---

## Scene 1 · The problem (0:00 – 0:12)

**Visual:** title card on plain background.

**Subtitle (EN):** Most AI scientists fail silently. When an audit catches a problem, the run halts — and a human has to clean up.

**Subtitle (ZH):** 现有的 AI 科研系统遇到 audit 失败就 halt 了 — 然后让人接手收拾。

---

## Scene 2 · Ai4S UI overview (0:12 – 0:25)

**Visual:**
- Browser at `http://localhost:18910/`
- Sidebar: list of runs + smart-truncated titles
- Bottom: live CPU/MEM/GPU bars
- Click `New run`

**Subtitle (EN):** Ai4S exposes everything — chat timeline, per-call drawer, live system monitor.

**Subtitle (ZH):** Ai4S 全部透明 — chat timeline、点开看 tool call detail、实时 CPU/GPU 监控。

---

## Scene 3 · Launch a run (0:25 – 0:40)

**Visual:**
- New Run sheet open
- Topic input: `warmup-cosine ablation for InfoNCE temperature on CIFAR-10 ResNet-18`
- Effort = `lite`, Provider = `ark · multi-model`, Model = `deepseek-v4-pro`
- Estimated cost pill: `$0.019–$0.066`
- Click `Start run`

**Subtitle (EN):** Deliberately under-powered: 5 epochs, synth data, 3 seeds. A good system should detect this and report honestly.

**Subtitle (ZH):** 故意选一个证据弱的 topic — 5 epochs / 合成数据 / 3 seeds。优秀系统该察觉并诚实报告。

---

## Scene 4 · P1–P5 streaming (0:40 – 0:55)

**Visual:** time-lapse the run.
- Phases appear in chat timeline one by one with status icons.
- P4 self-heals: 3 attempts, last passes (point this out).
- Tool call cards stream in real time.

**Subtitle (EN):** P4 generated code fails twice (rc≠0). Self-heal → attempt 3 passes.

**Subtitle (ZH):** P4 代码生成前 2 次 rc≠0，第 3 次自愈通过。

---

## Scene 5 · Audit chain finds problems (0:55 – 1:05)

**Visual:**
- Audit section expands.
- Click `claim_evidence` → drawer shows `support_ratio = 12/22 = 54.5%`, verdict FAIL.
- Click `kill_argument` → drawer shows 6 atomic points, 5 critical/major unresolved.

**Subtitle (EN):** Five independent audits find: claim support 54.5%, kill-argument 6 unresolved attacks. 12 blocking hints aggregated.

**Subtitle (ZH):** 5 个独立 audit 发现：claim 支持率 54%，kill argument 6 点未解决。聚合为 12 个 blocking hints。

---

## Scene 6 · P5b Revise (1:05 – 1:15)

**Visual:**
- P5b card appears in timeline.
- Click P5b → drawer shows `mode=revise, n_hints=11, blocking=11`
- Then drawer shows the revised abstract diff (or scroll the new paper.tex).

**Subtitle (EN):** P5b reads the hints, patches paper.tex — narrows scope, no fabricated evidence.

**Subtitle (ZH):** P5b 读 hints 改 paper.tex — 缩 scope，绝不编造证据。

---

## Scene 7 · Re-audit and downgrade (1:15 – 1:25)

**Visual:**
- Audit chain runs again.
- Some upgrade (citation_audit WARN→PASS), some still fail (kill_argument still FAIL).
- Hero pill shows `↻ 2/1 · accept with limitations` (highlight)

**Subtitle (EN):** Round 1 re-audit: budget exhausted. System degrades to accept-with-limitations — refuses to silently publish.

**Subtitle (ZH):** 第 2 轮 audit 后预算用完 — 触发 accept-with-limitations，拒绝伪装通过。

---

## Scene 8 · The Limitations section (1:25 – 1:35)

**Visual:**
- Click P5b "files" button → open `paper.tex` from drawer.
- Scroll to `\section{Limitations}` (or show pre-cut PDF).
- Highlight 12 bullets — pan to one specific bullet: "Claim support: only 48% directly supported".
- Side caption: this 48% = exact value 11/23 from `claim_evidence_v2.json`.

**Subtitle (EN):** 12 bullets — each traceable to a specific audit hint. Zero fabricated content. The system prompt FORBIDS inventing limitations.

**Subtitle (ZH):** 12 条 Limitations — 全部对应一个具体 audit hint。零虚构。system prompt 明令禁止编造未提的限制。

---

## Scene 9 · Closing (1:35 – 1:45)

**Visual:** title card with key numbers.

**Subtitle (EN):**
- 50 min · $0.10 · 139,559 tokens
- 12 problems found → 12 honest bullets
- Code: github.com/<TBD>/Ai4S

**Subtitle (ZH):**
- 50 分钟 · $0.10 · 139,559 tokens
- 找到 12 个问题 → 诚实写 12 条 limitations
- 项目地址：github.com/<TBD>/Ai4S

---

## Recording commands (reference)

```bash
# Start screen recording (Peek, GIF/MP4 record)
peek &

# Or OBS Studio for higher quality
obs &

# Start server + browser
PORT=18910 node server.js &
xdg-open http://127.0.0.1:18910

# Replay an existing run: navigate to /?run=20260529-003346
# (the actual case-study run is already on disk; UI will replay every artefact and event)
```

## Post-production checklist

- [ ] Add bilingual subtitles (recommend bottom-left EN, bottom-right ZH or two-line stacked)
- [ ] Highlight key UI elements with red boxes (use video editor's annotation, e.g. DaVinci Resolve)
- [ ] Background music: subtle (10% volume), royalty-free
- [ ] Outro card: BAAI logo + GitHub URL + team name
- [ ] Export: MP4, 1920×1080, max 100MB (BAAI form limit)

## Alternate (90s tight cut)

If 90s is hard: drop Scene 4 (time-lapse), let UI screenshot in Scene 5 carry P1–P5 evidence. Saves ~15s.

## Alternate (60s elevator pitch)

For social-media short cut:
- 0–10s: problem (Scene 1)
- 10–25s: launch + skip to FAIL audits (Scene 5 highlight only)
- 25–40s: P5b revise + downgrade (Scenes 6+7 combined)
- 40–55s: 12-bullet Limitations close-up (Scene 8)
- 55–60s: numbers + URL (Scene 9)
